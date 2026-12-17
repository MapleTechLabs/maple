import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, expect, it } from "@effect/vitest"
import {
	DateTime,
	Cause,
	ConfigProvider,
	Effect,
	Exit,
	Layer,
	Option,
	Predicate,
	Schema,
	Array as Arr,
	String as Str,
	Clock,
} from "effect"
import {
	ErrorIssuePullRequestInvalidError,
	OrgId,
	type PullRequestSummary,
	type WorkflowState,
} from "@maple/domain/http"
import { ErrorIssueId } from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	ErrorIssueEvents,
	ErrorIssuePullRequests,
	ErrorIssues,
	ErrorIssueVerifications,
} from "@maple/db/tables"
import { Database, type DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { PullRequestLookup } from "./PullRequestLookup"
import {
	hasPostMergeVersion,
	IssueFixVerificationService,
	occurrenceRatePerHour,
	type PullRequestEventInput,
} from "./IssueFixVerificationService"

const APP_BASE_URL = "https://app.maple.test"
const ORG = Schema.decodeSync(OrgId)("org_verification")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_verification_other")
const REPO = "MapleTechLabs/maple"
const PR_URL = `https://github.com/${REPO}/pull/612`

const HOUR = 60 * 60_000
const DAY = 24 * HOUR

const createdDbs: TestDb[] = []
afterEach(async () => {
	await cleanupTestDbs(createdDbs)
})

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3478",
			MCP_PORT: "3479",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: APP_BASE_URL,
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

/**
 * `lookup` stands in for the provider. Omitted, it answers "nothing known" and
 * "no repositories connected" — exactly what a deployment with no VCS
 * integration does — so every test written before hydration existed keeps
 * exercising the unenriched path.
 */
const makeLayer = (
	lookup?: {
		readonly pullRequest?: () => PullRequestSummary | undefined
		readonly repositories?: ReadonlyArray<string>
	},
	// Overridable so a test can build two service instances over one database —
	// one healthy, one with a sabotaged client — and observe the same rows.
	databaseLive: Layer.Layer<Database> = createTestDb(createdDbs).layer,
) => {
	const envLive = Env.layer.pipe(Layer.provide(testConfig()))
	const actorsLive = ErrorActorsService.layer.pipe(Layer.provide(databaseLive))
	const workflowLive = Layer.effect(ErrorIssueWorkflowService, ErrorIssueWorkflowService.make).pipe(
		Layer.provide(AuditLogService.layerMemory),
		Layer.provide(databaseLive),
		Layer.provide(actorsLive),
	)
	const lookupLive =
		lookup === undefined
			? PullRequestLookup.none
			: Layer.succeed(PullRequestLookup, {
					fetch: () =>
						Effect.sync(() => {
							const pr = lookup.pullRequest?.()
							return pr === undefined ? Option.none() : Option.some(pr)
						}),
					listRepositories: () => Effect.succeed(lookup.repositories ?? []),
				})
	const verificationLive = Layer.effect(IssueFixVerificationService, IssueFixVerificationService.make).pipe(
		Layer.provide(Layer.mergeAll(databaseLive, envLive, actorsLive, workflowLive, lookupLive)),
	)
	return Layer.mergeAll(verificationLive, workflowLive, actorsLive, databaseLive)
}

interface SeedIssueOptions {
	readonly workflowState?: WorkflowState
	readonly severity?: "critical" | "high" | "medium" | "low" | null
	readonly seenVersions?: ReadonlyArray<string>
	readonly occurrenceCount?: number
	readonly spanMs?: number
}

const seedIssue = (options: SeedIssueOptions = {}) =>
	Effect.gen(function* () {
		const database = yield* Database
		const id = Schema.decodeSync(ErrorIssueId)(randomUUID())
		const now = yield* Clock.currentTimeMillis
		const spanMs = options.spanMs ?? 10 * HOUR
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(ErrorIssues).values({
					id,
					orgId: ORG,
					kind: "error",
					fingerprintHash: `fp-${Str.slice(0, 8)(id)}`,
					serviceName: "checkout",
					exceptionType: "TypeError",
					exceptionMessage: "undefined is not a function",
					errorLabel: "",
					topFrame: "src/checkout.ts:42",
					workflowState: options.workflowState ?? "in_review",
					severity: options.severity === undefined ? "low" : options.severity,
					firstSeenAt: now - spanMs,
					lastSeenAt: now,
					occurrenceCount: options.occurrenceCount ?? 200,
					seenVersionsJson: options.seenVersions ?? ["v1", "v2"],
					createdAt: now,
					updatedAt: now,
				}),
			),
		)
		return id
	})

const readIssueState = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssues)
					.select()
					.where(($) => [$.id.eq(issueId)])
					.limit(1),
			),
		)
		return rows[0]
	})

const readVerification = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					.select()
					.where(($) => [$.issueId.eq(issueId)])
					.limit(1),
			),
		)
		return rows[0]
	})

/** The issue's verification row, failing the test when there is none. */
const requireVerification = (issueId: ErrorIssueId) =>
	Effect.map(readVerification(issueId), (row) => {
		assert.isDefined(row)
		return row
	})

const readAllVerifications = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		return yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueVerifications)
					.select()
					.where(($) => [$.issueId.eq(issueId)]),
			),
		)
	})

const readEventTypes = (issueId: ErrorIssueId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(ErrorIssueEvents)
					.select("type")
					.where(($) => [$.issueId.eq(issueId)]),
			),
		)
		return Arr.map(rows, (row) => row.type)
	})

const mergeEvent = (overrides: Partial<PullRequestEventInput> = {}): PullRequestEventInput => ({
	orgId: ORG,
	provider: "github",
	externalRepoId: "999",
	repoFullName: REPO,
	number: 612,
	action: "closed",
	url: PR_URL,
	title: "Fix the checkout crash",
	body: null,
	authorLogin: "octocat",
	merged: true,
	mergeCommitSha: "abc123",
	mergedAtMs: DateTime.nowUnsafe().epochMilliseconds,
	...overrides,
})

describe("occurrenceRatePerHour", () => {
	it("averages occurrences over the observed span", () => {
		const now = DateTime.nowUnsafe().epochMilliseconds
		expect(
			occurrenceRatePerHour({
				occurrenceCount: 100,
				firstSeenAt: now - 10 * HOUR,
				lastSeenAt: now,
			}),
		).toBeCloseTo(10)
	})

	it("returns zero for a degenerate span or no occurrences", () => {
		const now = DateTime.nowUnsafe().epochMilliseconds
		expect(occurrenceRatePerHour({ occurrenceCount: 5, firstSeenAt: now, lastSeenAt: now })).toBe(0)
		expect(
			occurrenceRatePerHour({
				occurrenceCount: 0,
				firstSeenAt: now - HOUR,
				lastSeenAt: now,
			}),
		).toBe(0)
	})
})

describe("hasPostMergeVersion", () => {
	it("is true when a build absent from the baseline is observed", () => {
		expect(hasPostMergeVersion(["v1", "v2"], ["v3"])).toBe(true)
		expect(hasPostMergeVersion(["v1"], ["v1", "v2"])).toBe(true)
	})

	it("is false when every observed build was already running at merge time", () => {
		expect(hasPostMergeVersion(["v1", "v2"], ["v1"])).toBe(false)
		expect(hasPostMergeVersion(["v1", "v2"], ["v2", "v1"])).toBe(false)
	})

	it("treats an absent build signal as no evidence, unlike the regression rule", () => {
		// `isRegression` errs toward reopening on empty version data. Verification
		// must NOT: doing so would refute every fix from a service that does not
		// report `service.version`.
		expect(hasPostMergeVersion(["v1"], [])).toBe(false)
		expect(hasPostMergeVersion(["v1"], ["", ""])).toBe(false)
		expect(hasPostMergeVersion([], [])).toBe(false)
	})
})

describe("linkPullRequest", () => {
	it.effect("stores a parsed link and records a pr_linked event", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const doc = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(doc.repoFullName).toBe(REPO)
				expect(doc.number).toBe(612)
				expect(doc.state).toBe("open")
				expect(doc.linkSource).toBe("user")
				expect(yield* readEventTypes(issueId)).toContain("pr_linked")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("normalizes a review-tab URL and is idempotent on repeat links", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const first = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				const second = yield* service.linkPullRequest(ORG, null, issueId, `${PR_URL}/files`, "agent")
				// Same row, not a duplicate — three independent paths create this link.
				expect(second.id).toBe(first.id)
				const listed = yield* service.listPullRequests(ORG, issueId)
				expect(listed.pullRequests).toHaveLength(1)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("rejects a URL that is not a pull request", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const exit = yield* service
					.linkPullRequest(ORG, null, issueId, "https://github.com/o/r/issues/7", "user")
					.pipe(Effect.exit)
				// Asserted by tag, not just "it failed": this endpoint fails three ways,
				// and a bare Failure check passes just as happily when the issue lookup
				// or persistence broke instead — which is a 5xx wearing a 400's clothes.
				assert(Exit.isFailure(exit))
				const error = Cause.findErrorOption(exit.cause)
				assert(Option.isSome(error))
				assert.instanceOf(error.value, ErrorIssuePullRequestInvalidError)
				expect(error.value.rawUrl).toBe("https://github.com/o/r/issues/7")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("refuses to link a pull request onto another org's issue", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				// Same issue id, wrong tenant. A dropped `orgId` predicate here is a
				// cross-tenant write, and both externally-driven callers (the MCP tool
				// and POST /issues/:issueId/pull-requests) reach this path.
				const exit = yield* service
					.linkPullRequest(OTHER_ORG, null, issueId, PR_URL, "user")
					.pipe(Effect.exit)
				assert(Exit.isFailure(exit))
				const error = Cause.findErrorOption(exit.cause)
				assert(Option.isSome(error))
				expect(error.value._tag).toBe("@maple/http/errors/ErrorIssueNotFoundError")
				expect(yield* readAllVerifications(issueId)).toHaveLength(0)
			}).pipe(Effect.provide(layer))
		}),
	)
})

const summary = (overrides: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
	number: 612,
	title: "Guard the null customer id",
	url: PR_URL,
	authorLogin: "octocat",
	state: "open",
	headRef: "fix/null-customer",
	baseRef: "main",
	isDraft: false,
	updatedAtMs: DateTime.nowUnsafe().epochMilliseconds,
	mergedAtMs: null,
	mergeCommitSha: null,
	...overrides,
})

describe("linkPullRequest hydration", () => {
	it.effect("fills in the title, author and state the provider reports", () =>
		Effect.gen(function* () {
			const layer = makeLayer({ pullRequest: () => summary({ state: "closed" }) })
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const doc = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(doc.title).toBe("Guard the null customer id")
				expect(doc.authorLogin).toBe("octocat")
				expect(doc.state).toBe("closed")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("still stores the link when the provider knows nothing", () =>
		// The repo was never connected, or GitHub had a bad minute. Neither is a
		// reason to reject a well-formed link.
		Effect.gen(function* () {
			const layer = makeLayer({ repositories: [REPO] })
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const doc = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(doc.title).toBeNull()
				expect(doc.state).toBe("open")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("opens a verification window for a pull request that already merged", () =>
		// The regression this exists to prevent: GitHub never redelivers a past
		// `closed` event, so without opening the window here the issue would wait
		// in `in_review` for a webhook that is never coming.
		Effect.gen(function* () {
			const mergedAtMs = (yield* Clock.currentTimeMillis) - HOUR
			const layer = makeLayer({
				pullRequest: () =>
					summary({ state: "merged", mergedAtMs, mergeCommitSha: Str.repeat(40)("a") }),
			})
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const doc = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(doc.state).toBe("merged")

				const verification = yield* requireVerification(issueId)
				expect(verification).toBeDefined()
				expect(verification?.status).toBe("waiting")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
				expect(yield* readEventTypes(issueId)).toContain("pr_merged")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("does not open a second window when the merged PR is attached twice", () =>
		Effect.gen(function* () {
			const layer = makeLayer({
				pullRequest: () =>
					summary({ state: "merged", mergedAtMs: DateTime.nowUnsafe().epochMilliseconds - HOUR }),
			})
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				yield* service.linkPullRequest(ORG, null, issueId, `${PR_URL}/files`, "user")
				expect(yield* readAllVerifications(issueId)).toHaveLength(1)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("repairs a stale open link when the PR has since merged", () =>
		// Re-attaching is the user's only recourse when a `pull_request` webhook was
		// missed. The conflict path must refresh the existing row, not ignore it —
		// otherwise a merged PR stays recorded as `open` forever.
		Effect.gen(function* () {
			let state: PullRequestSummary = summary({ state: "open" })
			const layer = makeLayer({ pullRequest: () => state })
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const first = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(first.state).toBe("open")

				state = summary({ state: "merged", mergedAtMs: (yield* Clock.currentTimeMillis) - HOUR })
				const second = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(second.id).toBe(first.id)
				expect(second.state).toBe("merged")
				expect((yield* readVerification(issueId))?.status).toBe("waiting")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("never moves a merged link back to open from a summary read before the merge", () =>
		// Attach read the PR while open, the merge webhook landed, then attach wrote its stale view.
		Effect.gen(function* () {
			const layer = makeLayer({ pullRequest: () => summary({ state: "open" }) })
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				yield* service.onPullRequestEvent(mergeEvent())

				const again = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				expect(again.state).toBe("merged")
				expect(again.mergeCommitSha).toBe("abc123")
				expect(again.mergedAt).not.toBeNull()
				expect((yield* readVerification(issueId))?.status).toBe("waiting")
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("suggestRepository", () => {
	const suggestionFor = (seed: SeedIssueOptions = {}) =>
		Effect.gen(function* () {
			const service = yield* IssueFixVerificationService
			const issueId = yield* seedIssue(seed)
			const listed = yield* service.listPullRequests(ORG, issueId)
			return listed.suggestedRepository
		})

	it.effect("suggests nothing when no repositories are connected", () =>
		suggestionFor().pipe(
			Effect.map((suggested) => expect(suggested).toBeNull()),
			Effect.provide(makeLayer({ repositories: [] })),
		),
	)

	it.effect("suggests the only connected repository", () =>
		suggestionFor().pipe(
			Effect.map((suggested) => expect(suggested).toBe("octo/anything")),
			Effect.provide(makeLayer({ repositories: ["octo/anything"] })),
		),
	)

	it.effect("matches the service name against the repository name", () =>
		// The seeded issue's service is `checkout`.
		suggestionFor().pipe(
			Effect.map((suggested) => expect(suggested).toBe("octo/checkout-service")),
			Effect.provide(
				makeLayer({ repositories: ["octo/billing", "octo/checkout-service", "octo/web"] }),
			),
		),
	)

	it.effect("abstains when the service name matches more than one repository", () =>
		// A silent wrong preselection is worse than none: it is only noticed after
		// somebody attaches the wrong PR.
		suggestionFor().pipe(
			Effect.map((suggested) => expect(suggested).toBeNull()),
			Effect.provide(makeLayer({ repositories: ["octo/checkout-api", "octo/checkout-web"] })),
		),
	)

	it.effect("prefers a repository already linked to this issue", () =>
		Effect.gen(function* () {
			const layer = makeLayer({ repositories: ["octo/checkout-service"] })
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				const listed = yield* service.listPullRequests(ORG, issueId)
				// The name match would have said `octo/checkout-service`; an existing
				// link on this very issue is the stronger signal.
				expect(listed.suggestedRepository).toBe(REPO)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("falls back to where this org's fixes have most recently landed", () =>
		Effect.gen(function* () {
			const layer = makeLayer({ repositories: ["octo/one", "octo/two"] })
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const earlier = yield* seedIssue()
				yield* service.linkPullRequest(
					ORG,
					null,
					earlier,
					"https://github.com/octo/two/pull/7",
					"user",
				)
				// A different issue, no link of its own, and a service name that matches
				// neither repo — only the org-wide history is left to go on.
				const listed = yield* service.listPullRequests(ORG, yield* seedIssue())
				expect(listed.suggestedRepository).toBe("octo/two")
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("unlinkPullRequest", () => {
	it.effect("refuses to unlink through another org", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const link = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				const exit = yield* service
					.unlinkPullRequest(OTHER_ORG, null, issueId, link.id)
					.pipe(Effect.exit)
				assert(Exit.isFailure(exit))
				// The link must survive: deleting it would be a cross-tenant write.
				const listed = yield* service.listPullRequests(ORG, issueId)
				expect(listed.pullRequests).toHaveLength(1)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("removes the link and abandons any verification riding on it", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const link = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				yield* service.onPullRequestEvent(mergeEvent())
				expect((yield* readVerification(issueId))?.status).toBe("waiting")

				const remaining = yield* service.unlinkPullRequest(ORG, null, issueId, link.id)
				expect(remaining.pullRequests).toHaveLength(0)
				// Without this the issue stays pinned in `verifying` with no PR to verify.
				expect((yield* readVerification(issueId))?.status).toBe("abandoned")
				expect(yield* readEventTypes(issueId)).toContain("pr_unlinked")
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("onPullRequestEvent — merge", () => {
	it.effect("opens a verification window and moves the issue to verifying", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				// 200 occurrences over 10h = 20/hour, so the derived window is one hour,
				// which `low`'s [12h, 14d] band clamps up to 12h.
				const issueId = yield* seedIssue({
					severity: "low",
					occurrenceCount: 200,
					spanMs: 10 * HOUR,
					seenVersions: ["v1", "v2"],
				})
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")

				const mergedAtMs = yield* Clock.currentTimeMillis
				const outcome = yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs }))
				expect(outcome.verificationsOpened).toBe(1)

				const issue = yield* readIssueState(issueId)
				expect(issue?.workflowState).toBe("verifying")

				const verification = yield* requireVerification(issueId)
				expect(verification?.status).toBe("waiting")
				// The baseline is the snapshot everything downstream tests membership against.
				expect(verification?.baselineVersionsJson).toEqual(["v1", "v2"])
				expect(verification?.baselineRatePerHour).toBeCloseTo(20)
				expect(verification?.verifyAfter).toBeCloseTo(mergedAtMs + 12 * HOUR, -4)

				const events = yield* readEventTypes(issueId)
				expect(events).toContain("pr_merged")
				expect(events).toContain("verification_started")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("gives a rarer error a longer window than a busy one", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const busy = yield* seedIssue({
					severity: "critical",
					occurrenceCount: 10_000,
					spanMs: DAY,
				})
				const quiet = yield* seedIssue({
					severity: "critical",
					occurrenceCount: 3,
					spanMs: 7 * DAY,
				})
				yield* service.linkPullRequest(ORG, null, busy, PR_URL, "agent")
				yield* service.linkPullRequest(
					ORG,
					null,
					quiet,
					`https://github.com/${REPO}/pull/613`,
					"agent",
				)
				const mergedAtMs = yield* Clock.currentTimeMillis
				yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs }))
				yield* service.onPullRequestEvent(mergeEvent({ number: 613, mergedAtMs }))

				const busyWindow = (yield* requireVerification(busy)).verifyAfter
				const quietWindow = (yield* requireVerification(quiet)).verifyAfter
				expect(busyWindow).toBeDefined()
				expect(quietWindow).toBeDefined()
				expect(quietWindow).toBeGreaterThan(busyWindow)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("does not open a second window for a redelivered merge", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				const second = yield* service.onPullRequestEvent(mergeEvent())
				expect(second.verificationsOpened).toBe(0)

				expect(yield* readAllVerifications(issueId)).toHaveLength(1)
			}).pipe(Effect.provide(layer))
		}),
	)

	// GitHub reports `merged: true` on every action after the merge, so a title
	// edit or a redelivery months later arrives looking exactly like the merge.
	it.effect("does not reopen a settled verification when the merged PR is edited later", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ severity: "low" })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				yield* service.applyVerdict(
					yield* requireVerification(issueId),
					"verified",
					"No occurrences.",
					yield* Clock.currentTimeMillis,
				)
				expect((yield* readIssueState(issueId))?.workflowState).toBe("done")

				const later = yield* service.onPullRequestEvent(
					mergeEvent({ action: "edited", title: "Fix the checkout crash (typo)" }),
				)
				expect(later.verificationsOpened).toBe(0)
				expect(yield* readAllVerifications(issueId)).toHaveLength(1)
				expect((yield* readIssueState(issueId))?.workflowState).toBe("done")
				const merges = Arr.filter(yield* readEventTypes(issueId), (type) => type === "pr_merged")
				expect(merges).toHaveLength(1)
			}).pipe(Effect.provide(layer))
		}),
	)

	// The guard is per link, not per issue: detaching a PR and attaching it again
	// is somebody asking for the check to run again.
	it.effect("verifies again after the PR is unlinked and linked back", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const link = yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				yield* service.applyVerdict(
					yield* requireVerification(issueId),
					"not_fixed",
					"Still firing.",
					yield* Clock.currentTimeMillis,
				)

				yield* service.unlinkPullRequest(ORG, null, issueId, link.id)
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "user")
				const again = yield* service.onPullRequestEvent(mergeEvent())
				expect(again.verificationsOpened).toBe(1)
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("marks the link closed, and opens nothing, when a PR closes unmerged", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				const outcome = yield* service.onPullRequestEvent(
					mergeEvent({ merged: false, mergedAtMs: null, mergeCommitSha: null }),
				)
				expect(outcome.verificationsOpened).toBe(0)
				expect(yield* readVerification(issueId)).toBeUndefined()
				expect((yield* readIssueState(issueId))?.workflowState).toBe("in_review")

				const links = yield* service.listPullRequests(ORG, issueId)
				expect(links.pullRequests[0]?.state).toBe("closed")
			}).pipe(Effect.provide(layer))
		}),
	)

	// Queue deliveries are unordered: a pre-merge event (opened/edited/synchronize)
	// can land after the merged one. A GitHub merge is irreversible, so it must
	// never regress the link's state or null the merge metadata the verification
	// window was opened from.
	it.effect("a stale non-merged event cannot regress a merged link", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				// The out-of-order "edited" from before the merge arrives late.
				yield* service.onPullRequestEvent(
					mergeEvent({ action: "edited", merged: false, mergedAtMs: null, mergeCommitSha: null }),
				)
				const links = yield* service.listPullRequests(ORG, issueId)
				expect(links.pullRequests[0]?.state).toBe("merged")
				expect(links.pullRequests[0]?.mergeCommitSha).toBe("abc123")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("applies a newer reopen and drops an older close delivered after it", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				const unmerged = { merged: false, mergedAtMs: null, mergeCommitSha: null }
				const closed = yield* service.onPullRequestEvent(
					mergeEvent({ ...unmerged, action: "closed", providerUpdatedAtMs: 1_000_000 }),
				)
				expect(closed.linksUpdated).toBe(1)
				expect((yield* service.listPullRequests(ORG, issueId)).pullRequests[0]?.state).toBe("closed")

				const reopened = yield* service.onPullRequestEvent(
					mergeEvent({ ...unmerged, action: "reopened", providerUpdatedAtMs: 3_000_000 }),
				)
				expect(reopened.linksUpdated).toBe(1)
				expect((yield* service.listPullRequests(ORG, issueId)).pullRequests[0]?.state).toBe("open")

				const stale = yield* service.onPullRequestEvent(
					mergeEvent({ ...unmerged, action: "closed", providerUpdatedAtMs: 2_000_000 }),
				)
				expect(stale.linksUpdated).toBe(0)
				expect((yield* service.listPullRequests(ORG, issueId)).pullRequests[0]?.state).toBe("open")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("keeps a closed PR closed when it is edited", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				const unmerged = { merged: false, mergedAtMs: null, mergeCommitSha: null }
				yield* service.onPullRequestEvent(
					mergeEvent({
						...unmerged,
						action: "closed",
						prState: "closed",
						providerUpdatedAtMs: 1_000_000,
					}),
				)
				yield* service.onPullRequestEvent(
					mergeEvent({
						...unmerged,
						action: "edited",
						prState: "closed",
						providerUpdatedAtMs: 2_000_000,
					}),
				)
				expect((yield* service.listPullRequests(ORG, issueId)).pullRequests[0]?.state).toBe("closed")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("opens a missing verification from the stored merge, not a stale delivery's", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const database = yield* Database
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				// The merge landed but its verification insert never committed.
				const storedMergedAt = 5_000_000
				yield* database.execute((db) =>
					db.run(
						PG.update(ErrorIssuePullRequests)
							.set({
								state: "merged",
								mergedAt: storedMergedAt,
								mergeCommitSha: "abc123",
								providerUpdatedAt: 9_000_000,
							})
							.where(($) => [$.orgId.eq(ORG), $.issueId.eq(issueId)]),
					),
				)

				const outcome = yield* service.onPullRequestEvent(
					mergeEvent({
						mergedAtMs: 7_000_000,
						mergeCommitSha: "def456",
						providerUpdatedAtMs: 8_000_000,
					}),
				)
				expect(outcome.linksUpdated).toBe(0)
				expect(outcome.verificationsOpened).toBe(1)
				const verification = yield* requireVerification(issueId)
				expect(verification?.mergedAt).toBe(storedMergedAt)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("verifies a merge even on an issue somebody already closed", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ workflowState: "done" })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				const outcome = yield* service.onPullRequestEvent(mergeEvent())
				expect(outcome.verificationsOpened).toBe(1)
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("onPullRequestEvent — auto-linking", () => {
	it.effect("links an issue named by dashboard URL in the PR body", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				const outcome = yield* service.onPullRequestEvent(
					mergeEvent({
						action: "opened",
						merged: false,
						mergedAtMs: null,
						body: `Fixes ${APP_BASE_URL}/errors/issues/${issueId}`,
					}),
				)
				expect(outcome.linksAutoCreated).toBe(1)
				const links = yield* service.listPullRequests(ORG, issueId)
				expect(links.pullRequests[0]?.linkSource).toBe("auto")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("ignores a well-formed issue id belonging to another org", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				// A PR body is attacker-influenced text. An id that exists in some other
				// tenant must not produce a cross-org link.
				const foreignId = randomUUID()
				const outcome = yield* service.onPullRequestEvent(
					mergeEvent({
						action: "opened",
						merged: false,
						mergedAtMs: null,
						body: `${APP_BASE_URL}/errors/issues/${foreignId}`,
					}),
				)
				expect(outcome.linksAutoCreated).toBe(0)
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("does not treat a bare GitHub issue number as a Maple reference", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				yield* seedIssue()
				const outcome = yield* service.onPullRequestEvent(
					mergeEvent({ action: "opened", merged: false, mergedAtMs: null, body: "Fixes #42" }),
				)
				expect(outcome.linksAutoCreated).toBe(0)
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("refuteOnPostMergeOccurrence", () => {
	it.effect("cannot inspect or refute another org's verification window", () =>
		Effect.gen(function* () {
			const service = yield* IssueFixVerificationService
			const issueId = yield* seedIssue({ seenVersions: ["v1"] })
			yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
			yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs: yield* Clock.currentTimeMillis }))
			const result = yield* Effect.flip(service.listVerifications(OTHER_ORG, issueId))
			expect(result._tag).toBe("@maple/http/errors/ErrorIssueNotFoundError")
			const refuted = yield* service.refuteOnPostMergeOccurrence(
				OTHER_ORG,
				issueId,
				{ serviceVersions: ["v2"], firstSeenMs: yield* Clock.currentTimeMillis },
				yield* Clock.currentTimeMillis,
			)
			expect(refuted).toBe(false)
			const { verifications } = yield* service.listVerifications(ORG, issueId)
			expect(Arr.map(verifications, (verification) => verification.status)).toEqual(["waiting"])
			expect(yield* readEventTypes(issueId)).not.toContain("verification_verdict")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("a deferred build set starting before the merge cannot refute a new verification", () =>
		Effect.gen(function* () {
			const service = yield* IssueFixVerificationService
			const issueId = yield* seedIssue({ seenVersions: ["v1"] })
			yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
			const now = yield* Clock.currentTimeMillis
			const mergedAtMs = now - 60_000
			yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs }))
			const refuted = yield* service.refuteOnPostMergeOccurrence(
				ORG,
				issueId,
				{ serviceVersions: ["v1", "unseen"], firstSeenMs: mergedAtMs - 1 },
				now,
			)
			expect(refuted).toBe(false)
			expect((yield* readVerification(issueId))?.status).toBe("waiting")
			expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
			expect(yield* readEventTypes(issueId)).not.toContain("verification_verdict")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("refutes the fix when a post-merge build fires, with no agent pass", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ seenVersions: ["v1", "v2"] })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs: yield* Clock.currentTimeMillis }))

				const refuted = yield* service.refuteOnPostMergeOccurrence(
					ORG,
					issueId,
					{ serviceVersions: ["v3"], firstSeenMs: yield* Clock.currentTimeMillis },
					yield* Clock.currentTimeMillis,
				)
				expect(refuted).toBe(true)
				expect((yield* readVerification(issueId))?.status).toBe("not_fixed")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("in_progress")
				expect(yield* readEventTypes(issueId)).toContain("verification_verdict")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("leaves the window running for an old client on a pre-merge build", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ seenVersions: ["v1", "v2"] })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs: yield* Clock.currentTimeMillis }))

				const refuted = yield* service.refuteOnPostMergeOccurrence(
					ORG,
					issueId,
					{ serviceVersions: ["v1"], firstSeenMs: yield* Clock.currentTimeMillis },
					yield* Clock.currentTimeMillis,
				)
				expect(refuted).toBe(false)
				expect((yield* readVerification(issueId))?.status).toBe("waiting")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("does nothing when the issue has no live verification", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				expect(
					yield* service.refuteOnPostMergeOccurrence(
						ORG,
						issueId,
						{ serviceVersions: ["v9"], firstSeenMs: yield* Clock.currentTimeMillis },
						yield* Clock.currentTimeMillis,
					),
				).toBe(false)
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("applyVerdict", () => {
	it.effect("auto-closes a low-severity issue on a verified verdict", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ severity: "low" })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				const verification = yield* requireVerification(issueId)

				yield* service.applyVerdict(
					verification,
					"verified",
					"No occurrences.",
					yield* Clock.currentTimeMillis,
				)
				expect((yield* readVerification(issueId))?.status).toBe("verified")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("done")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("leaves a critical issue for a human on a verified verdict", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ severity: "critical" })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				const verification = yield* requireVerification(issueId)

				yield* service.applyVerdict(
					verification,
					"verified",
					"No occurrences.",
					yield* Clock.currentTimeMillis,
				)
				// The verdict is recorded and visible; the close is a human's call.
				expect((yield* readVerification(issueId))?.status).toBe("verified")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
				expect(yield* readEventTypes(issueId)).toContain("verification_verdict")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("reopens the issue on a not_fixed verdict at any severity", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ severity: "critical" })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				const verification = yield* requireVerification(issueId)

				yield* service.applyVerdict(
					verification,
					"not_fixed",
					"Still firing.",
					yield* Clock.currentTimeMillis,
				)
				expect((yield* readIssueState(issueId))?.workflowState).toBe("in_progress")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("re-arms one longer window on the first inconclusive verdict", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				const first = yield* requireVerification(issueId)

				const nowMs = yield* Clock.currentTimeMillis
				yield* service.applyVerdict(first, "inconclusive", "Not enough traffic.", nowMs)
				const retried = yield* requireVerification(issueId)
				expect(retried?.status).toBe("waiting")
				expect(retried?.attempt).toBe(1)
				expect(retried?.verifyAfter).toBeGreaterThan(nowMs)
				// Still verifying — the issue has not been handed back yet.
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("hands the issue back after the second inconclusive verdict", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ workflowState: "in_progress" })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())

				const first = yield* requireVerification(issueId)
				yield* service.applyVerdict(
					first,
					"inconclusive",
					"Too quiet.",
					yield* Clock.currentTimeMillis,
				)
				const second = yield* requireVerification(issueId)
				yield* service.applyVerdict(
					second,
					"inconclusive",
					"Still too quiet.",
					yield* Clock.currentTimeMillis,
				)

				const final = yield* requireVerification(issueId)
				expect(final?.status).toBe("inconclusive")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("in_review")
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("dueVerifications", () => {
	it.effect("returns only waiting rows whose window has closed", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())

				expect(yield* service.dueVerifications(yield* Clock.currentTimeMillis, 10)).toHaveLength(0)

				const verification = yield* requireVerification(issueId)
				assert.isDefined(verification)
				const dueAtMs = verification.verifyAfter
				expect(yield* service.dueVerifications(dueAtMs + 1000, 10)).toHaveLength(1)

				// A running row is somebody else's work, not due work.
				yield* service.markRunning(verification, null, yield* Clock.currentTimeMillis)
				expect(yield* service.dueVerifications(dueAtMs + 1000, 10)).toHaveLength(0)
			}).pipe(Effect.provide(layer))
		}),
	)

	// A page with no order lets the same rows fill every tick while others wait.
	it.effect("returns the least recently touched rows first, so a deferred row goes to the back", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const nowMs = yield* Clock.currentTimeMillis
				const recent = yield* seedIssue()
				const overdue = yield* seedIssue()
				yield* service.linkPullRequest(ORG, null, recent, PR_URL, "agent")
				yield* service.linkPullRequest(
					ORG,
					null,
					overdue,
					`https://github.com/${REPO}/pull/613`,
					"agent",
				)
				yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs: nowMs }))
				yield* service.onPullRequestEvent(mergeEvent({ number: 613, mergedAtMs: nowMs - 30 * DAY }))
				const dueAt = nowMs + 365 * DAY
				const rows = yield* service.dueVerifications(dueAt, 10)
				const defer = (issueId: ErrorIssueId, atMs: number) =>
					Effect.forEach(
						Arr.filter(rows, (row) => row.issueId === issueId),
						(row) => service.deferVerification(row, atMs),
					)

				// Deferring one row puts the other ahead of it, whichever was opened first.
				yield* defer(recent, dueAt)
				expect(Arr.map(yield* service.dueVerifications(dueAt, 1), (row) => row.issueId)).toEqual([
					overdue,
				])
				yield* defer(overdue, dueAt + 1)
				expect(Arr.map(yield* service.dueVerifications(dueAt + 1, 1), (row) => row.issueId)).toEqual([
					recent,
				])
			}).pipe(Effect.provide(layer))
		}),
	)
})

/** An effect-orm insert into `table`, read off the builder's runtime shape. */
const isInsertInto = (query: unknown, table: string): boolean =>
	Predicate.hasProperty(query, "_tag") &&
	query._tag === "CHInsert" &&
	Predicate.hasProperty(query, "_state") &&
	Predicate.hasProperty(query._state, "table") &&
	Predicate.hasProperty(query._state.table, "name") &&
	query._state.table.name === table

/**
 * The client with one table's inserts sabotaged, inside and outside
 * transactions: a stand-in for the connection dying mid-write, which
 * `applyVerdict` must survive without settling a row it did not fully record.
 * It is a driver error, so `Database.execute` absorbs it as it would a real one.
 */
const failInsertOf = (db: MapleDb, failTable: string): MapleDb => {
	const orm: MapleDb = {
		...db,
		run: (query, params) =>
			isInsertInto(query, failTable)
				? Effect.fail(
						new Orm.DatabaseError({
							message: "injected insert failure",
							sql: `insert into ${failTable} (sabotaged)`,
							reason: "ConnectionError",
							cause: new Error("injected insert failure"),
						}),
					)
				: db.run(query, params),
	}
	return orm
}

const failingEventInsertLayer = (base: Layer.Layer<Database>) =>
	Layer.effect(
		Database,
		Effect.gen(function* () {
			const real = yield* Database
			return {
				execute: (fn) => real.execute((db) => fn(failInsertOf(db, "error_issue_events"))),
			} satisfies DatabaseApi
		}),
	).pipe(Layer.provide(base))

describe("applyVerdict — race and failure discipline", () => {
	it.effect("a stale verified verdict cannot overwrite a decisive refutation", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ severity: "low", seenVersions: ["v1", "v2"] })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs: yield* Clock.currentTimeMillis }))

				// The tick read the row while it was still waiting…
				const stale = yield* requireVerification(issueId)
				assert.isDefined(stale)
				// …and the error tick refuted it before the tick's verdict landed.
				expect(
					yield* service.refuteOnPostMergeOccurrence(
						ORG,
						issueId,
						{ serviceVersions: ["v3"], firstSeenMs: yield* Clock.currentTimeMillis },
						yield* Clock.currentTimeMillis,
					),
				).toBe(true)

				yield* service.applyVerdict(
					stale,
					"verified",
					"computed from a stale window",
					yield* Clock.currentTimeMillis,
				)

				// The refutation must stand: no overwrite, no auto-close.
				expect((yield* readVerification(issueId))?.status).toBe("not_fixed")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("in_progress")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("markRunning cannot resurrect a refuted verification", () =>
		Effect.gen(function* () {
			const layer = makeLayer()
			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const issueId = yield* seedIssue({ seenVersions: ["v1", "v2"] })
				yield* service.linkPullRequest(ORG, null, issueId, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent({ mergedAtMs: yield* Clock.currentTimeMillis }))

				const stale = yield* requireVerification(issueId)
				assert.isDefined(stale)
				expect(
					yield* service.refuteOnPostMergeOccurrence(
						ORG,
						issueId,
						{ serviceVersions: ["v3"], firstSeenMs: yield* Clock.currentTimeMillis },
						yield* Clock.currentTimeMillis,
					),
				).toBe(true)

				yield* service.markRunning(stale, null, yield* Clock.currentTimeMillis)
				expect((yield* readVerification(issueId))?.status).toBe("not_fixed")
			}).pipe(Effect.provide(layer))
		}),
	)

	it.effect("keeps the row due when its verdict event cannot commit", () =>
		Effect.gen(function* () {
			const base = createTestDb(createdDbs).layer
			const healthy = makeLayer(undefined, base)
			const faulty = makeLayer(undefined, failingEventInsertLayer(base))

			const issueId = yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const id = yield* seedIssue({ severity: "low" })
				yield* service.linkPullRequest(ORG, null, id, PR_URL, "agent")
				yield* service.onPullRequestEvent(mergeEvent())
				return id
			}).pipe(Effect.provide(healthy))

			yield* Effect.gen(function* () {
				const service = yield* IssueFixVerificationService
				const row = yield* requireVerification(issueId)
				assert.isDefined(row)
				const failure = yield* Effect.flip(
					service.applyVerdict(row, "verified", "No occurrences.", yield* Clock.currentTimeMillis),
				)
				assert.strictEqual(failure._tag, "@maple/http/errors/ErrorPersistenceError")
			}).pipe(Effect.provide(faulty))

			// The terminal status must not commit without its event: settled alone,
			// the row leaves `waiting`/`running` for good while the issue stays in
			// `verifying`, and no later tick can ever pick it back up.
			yield* Effect.gen(function* () {
				expect((yield* readVerification(issueId))?.status).toBe("waiting")
				expect((yield* readIssueState(issueId))?.workflowState).toBe("verifying")
			}).pipe(Effect.provide(healthy))
		}),
	)
})
