// The Foldkit repository scan scene tests on the Effect UI page: what each state shows, the
// filters, Scan now and its polling, and triage in the finding's sheet.
import {
	RepoScanConflictError,
	RepoScanForbiddenError,
	RepoScanPersistenceError,
	type RepoScanFindingsResponse,
	type RepoScanRepositoriesResponse,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { type RepoScanFindingKind, RepoScanId } from "@maple/domain/repo-scan"
import { Component, Query } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { init as fieldInit } from "@maple/views/kit/Field"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	cleanRepositoriesOf,
	FINDING_IDS,
	misconfigurationsOf,
	noFindings,
	noRepositories,
	noSandboxOf,
	partialScansOf,
	REPOSITORY_IDS,
	repositoriesOf,
	secretsOf,
	unscannedOf,
} from "../../../lab/security-repo-scan-fixture"
import { AppRoute, hrefOf } from "../../../route"
import { ShowToast } from "../../../app-requests"
import { ListRepoScanRepositories } from "../../../queries/security-repo-scan"
import { SECURITY_NOW_MS, securityFixtureEnvelope } from "../fixtures"
import { fileHrefOf } from "./derive"
import {
	PollRepoScans,
	RefreshRepoScanFindings,
	RepoScanMessage as Msg,
	type RepoScanModel,
	RequestRepoScan,
	RetryRepoScan,
	UpdateRepoScanFinding,
} from "./messages"
import { RepoScanPageNoDeps, seededRepoScanPage } from "./RepoScanPage"

const NOW = SECURITY_NOW_MS
const PAYMENTS = REPOSITORY_IDS.payments
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args: unknown } }>
}
/** The args of the pending run of the command named `name`. */
const argsFor = (s: Pending, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.pending, (entry) => entry.command.name === name))?.command.args

const propsOf = (kind: RepoScanFindingKind, isEnabled = true) => {
	const envelope = securityFixtureEnvelope("org_acme")
	return { ...envelope, context: { ...envelope.context, hasSecurityPosture: isEnabled }, kind }
}

type Answers = Readonly<{
	kind?: RepoScanFindingKind
	repositories?: RepoScanRepositoriesResponse
	findings?: RepoScanFindingsResponse
	canEdit?: boolean
}>

const answersOf = (answers: Answers) => {
	const kind = answers.kind ?? "secret"
	return {
		kind,
		queries: {
			grants: answers.canEdit === false ? MEMBER : ENGINEER,
			clock: NOW,
			repositories: answers.repositories ?? repositoriesOf(NOW),
			findings: answers.findings ?? (kind === "secret" ? secretsOf(NOW) : misconfigurationsOf(NOW)),
		},
	}
}

/** The page drawn over every read answered, its Model `seed` over the entry one. */
const drawn = (answers: Answers = {}, seed: Partial<RepoScanModel> = {}) =>
	Effect.gen(function* () {
		const { kind, queries } = answersOf(answers)
		const s = yield* HtmlScene.make(seededRepoScanPage(seed), propsOf(kind))
		s.given(
			{
				status: "open",
				repository: "all",
				shownRows: 100,
				requestingScans: [],
				pendingScans: [],
				runningScans: "",
				selectedId: null,
				isSheetOpen: false,
				reason: fieldInit(),
				isReasonSubmitted: false,
				savingStatus: null,
				...seed,
			},
			queries,
		)
		return s
	})

/** The page's logic with every read answered. */
const storied = (answers: Answers = {}) =>
	Effect.gen(function* () {
		const { kind, queries } = answersOf(answers)
		const s = yield* Story.make(RepoScanPageNoDeps, propsOf(kind))
		s.loaded("grants", queries.grants)
		s.loaded("clock", queries.clock)
		s.loaded("repositories", queries.repositories)
		s.loaded("findings", queries.findings)
		return s
	})

const forbiddenFailure = toLoadFailure(new RepoScanForbiddenError({ message: "Missing security:manage" }))
const repositories = HtmlLocator.role("table", { name: "Repositories" })
const inRepositories = (locator: Locator.Locator) => Locator.inside(repositories, locator)

it("setting a finding aside reads the repositories' open counts again", () => {
	const triage = UpdateRepoScanFinding.make({
		findingId: FINDING_IDS.awsKey,
		status: "dismissed",
		reason: "Test key",
	})
	expect(Query.invalidatesEntry(triage, ListRepoScanRepositories, { orgId: "org_acme" })).toBe(true)
})

describe("security repository scan pages", () => {
	it("entering reads the repositories and the page's kind of findings", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(RepoScanPageNoDeps, propsOf("misconfiguration"))
					const reads = Arr.map(
						Arr.filter(s.queryInfo, (info) => info.args !== undefined),
						(info) => info.name,
					)
					expect(reads).toEqual(expect.arrayContaining(["repositories", "findings"]))
					const findings = Arr.findFirst(s.queryInfo, (info) => info.name === "findings")
					expect(Option.getOrUndefined(findings)?.args).toMatchObject({ kind: "misconfiguration" })
					Arr.forEach(["grants", "clock", "repositories", "findings"] as const, (name) =>
						s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined()

		// outside the securityPosture rollout nothing is read and the page says so
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RepoScanPageNoDeps, propsOf("secret", false))
					assert.deepStrictEqual(
						Arr.filter(s.queryInfo, (info) => info.args !== undefined),
						[],
					)
					s.expect(Locator.text("Secret scanning is not enabled for this organization")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// while loading, the rail shows and the content is busy
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RepoScanPageNoDeps, propsOf("secret"))
					s.expect(HtmlLocator.role("link", { name: /Infrastructure as code/ })).toExist()
					s.expect(repositories).toBeAbsent()
					Arr.forEach(["grants", "clock", "repositories", "findings"] as const, (name) =>
						s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined()

		// a failed read shows the error with a retry that reads again
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RepoScanPageNoDeps, propsOf("misconfiguration"))
					Arr.forEach(["grants", "clock", "findings"] as const, (name) => s.keepPending(name))
					s.loadFailed(
						"repositories",
						toLoadFailure(new RepoScanPersistenceError({ message: "down" })),
					)
					s.expect(Locator.text("Couldn't load infrastructure scans")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					s.expectExact(RetryRepoScan)
					s.resolve(RetryRepoScan, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// with no connected repository, the page is the GitHub on-ramp
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ repositories: noRepositories, findings: noFindings })
					s.expect(Locator.text("Connect a repository to scan it for secrets")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Connect GitHub" })).toHaveAttribute(
						"href",
						hrefOf(AppRoute.Integrations({ search: {} })),
					)
				}),
			),
		).resolves.toBeUndefined()

		// secrets list open findings worst first with the commit that added them
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					const secrets = HtmlLocator.role("table", { name: "Secrets" })
					s.expect(secrets).toExist()
					s.expect(Locator.text("AWS access key")).toExist()
					s.expect(Locator.text("Stripe secret key")).toExist()
					s.expect(
						Locator.inside(secrets, HtmlLocator.role("columnheader", { name: "Committed" })),
					).toExist()
					// Dismissed findings wait behind the status filter.
					s.expect(Locator.text("Private key")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the repositories table says how each repository was last scanned", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.expect(inRepositories(Locator.text("full history"))).toExist()
					s.expect(inRepositories(Locator.text("2 secrets"))).toExist()
					s.expect(inRepositories(Locator.text("No open secrets"))).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// a never scanned repository and a failed scan are not called clean
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ repositories: unscannedOf(NOW), findings: noFindings })
					s.expect(Locator.text("Not scanned yet")).toExist()
					s.expect(Locator.text("Scan failed")).toExist()
					s.expect(Locator.text("The sandbox could not clone the repository.")).toExist()
					s.expect(Locator.text("No open secrets")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// every repository scanned with nothing open shows the calm clean state
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({
						kind: "misconfiguration",
						repositories: cleanRepositoriesOf(NOW),
						findings: noFindings,
					})
					// Each repository row says "No open misconfigurations" too; only the clean state says this.
					s.expect(
						Locator.text(
							"The latest scans checked the Terraform, CloudFormation, Kubernetes, Helm and Dockerfiles at each tracked branch's head.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// misconfigurations name the check, the resource and the file type
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ kind: "misconfiguration" })
					s.expect(HtmlLocator.role("table", { name: "Misconfigurations" })).toExist()
					s.expect(Locator.text("AWS-0086 · terraform")).toExist()
					s.expect(Locator.text("aws_s3_bucket.assets")).toExist()
					s.expect(HtmlLocator.role("columnheader", { name: "Committed" })).toBeAbsent()
					s.expect(Locator.text("Privileged container")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// the status filter shows fixed findings, and All shows every one
		await expect(
			run(
				Effect.gen(function* () {
					const fixed = yield* drawn({ kind: "misconfiguration" }, { status: "fixed" })
					fixed.expect(Locator.text("Privileged container")).toExist()
					fixed.expect(Locator.text("S3 Access block should block public ACL")).toBeAbsent()
					const all = yield* drawn({}, { status: "all" })
					all.expect(Locator.text("Private key")).toExist()
					all.expect(Locator.text("AWS access key")).toExist()
					// A pick lands in the Model and starts the list over.
					const s = yield* storied()
					s.send(Msg.ClickedShowMoreRows())
					s.send(Msg.PickedStatus({ value: "fixed" }))
					assert.deepStrictEqual([s.model.status, s.model.shownRows], ["fixed", 100])
				}),
			),
		).resolves.toBeUndefined()

		// the repository filter keeps one repository's findings and drops the repository name
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ kind: "misconfiguration" }, { repository: PAYMENTS })
					s.expect(Locator.text("Image user should not be 'root'")).toExist()
					s.expect(Locator.text("S3 Access block should block public ACL")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Scan now requests a scan, shows it queued, and polls until a newer scan finishes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storied()
					s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS })).expectExact(RequestRepoScan)
					// A second click while the first is out sends nothing.
					s.keepPending(RequestRepoScan).send(Msg.ClickedScanNow({ repositoryId: PAYMENTS }))
					assert.strictEqual(s.pending.length, 1)
					s.resolve(RequestRepoScan, { queued: true })
					s.expectExact(ShowToast)
					expect(argsFor(s, "app/ShowToast")).toMatchObject({ title: "Scan queued" })
					s.resolve(ShowToast, Component.noop)
					assert.strictEqual(s.model.pendingScans.length, 1)
					const queued = yield* drawn({}, { pendingScans: s.model.pendingScans })
					// The phone row's button and the scan column's, both locked while the scan is queued.
					const queuedButtons = HtmlLocator.role("button", { name: "Scan queued" })
					queued.expect(queuedButtons).toHaveCount(2)
					queued.expect(Locator.and(queuedButtons, Locator.attr("disabled"))).toHaveCount(2)
					s.send(Msg.TickedScanPoll({ nowMs: NOW + 5_000 })).expectExact(PollRepoScans)
					s.resolve(PollRepoScans, Component.noop)
					const rescanned: RepoScanRepositoriesResponse = {
						scanAvailable: true,
						repositories: Arr.map(repositoriesOf(NOW).repositories, (repository) =>
							repository.id === PAYMENTS && repository.latestScan !== null
								? {
										...repository,
										latestScan: {
											...repository.latestScan,
											id: Schema.decodeSync(RepoScanId)(
												"9e8d7c6b-5a49-4382-a716-152433221100",
											),
										},
									}
								: repository,
						),
					}
					s.loaded("repositories", rescanned)
					const scansKey = Arr.join(
						Arr.map(rescanned.repositories, (repository) =>
							Arr.join(
								[
									repository.id,
									repository.latestScan?.id ?? "",
									repository.latestScan?.status ?? "",
								],
								":",
							),
						),
						",",
					)
					s.subscription(`scans:${JSON.stringify(scansKey)}`, Msg.SawScans()).expectExact(
						RefreshRepoScanFindings,
					)
					s.resolve(RefreshRepoScanFindings, Component.noop)
					assert.deepStrictEqual(s.model.pendingScans, [])
				}),
			),
		).resolves.toBeUndefined()

		// a scan nobody here asked for is polled while it runs, and its findings read once it settles
		await expect(
			run(
				Effect.gen(function* () {
					const scanning = (
						status: "running" | "completed",
						startedAt = NOW,
					): RepoScanRepositoriesResponse => ({
						scanAvailable: true,
						repositories: Arr.map(repositoriesOf(NOW).repositories, (repository) =>
							repository.id === PAYMENTS && repository.latestScan !== null
								? {
										...repository,
										latestScan: { ...repository.latestScan, status, startedAt },
									}
								: repository,
						),
					})
					const s = yield* storied({ repositories: scanning("running") })
					s.send(Msg.SawScans()).expectNone()
					s.subscription("scanPoll:true", Msg.TickedScanPoll({ nowMs: NOW + 5_000 })).expectExact(
						PollRepoScans,
					)
					s.resolve(PollRepoScans, Component.noop)
					s.loaded("repositories", scanning("completed"))
					s.send(Msg.SawScans()).expectExact(RefreshRepoScanFindings)
					s.resolve(RefreshRepoScanFindings, Component.noop)
					// One left running since yesterday was lost: it is not polled for.
					s.loaded("repositories", scanning("running", NOW - 86_400_000))
					s.send(Msg.TickedScanPoll({ nowMs: NOW + 10_000 })).expectNone()
				}),
			),
		).resolves.toBeUndefined()

		// one failed poll keeps the page; a refused read does not
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						seededRepoScanPage({
							pendingScans: [
								{ repositoryId: PAYMENTS, requestedAtMs: NOW, previousScanId: null },
							],
						}),
						propsOf("secret"),
					)
					const { queries } = answersOf({})
					s.loaded("grants", queries.grants).loaded("clock", queries.clock)
					s.loaded("repositories", queries.repositories).loaded("findings", queries.findings)
					const poll = () => {
						s.subscription("scanPoll:true", Msg.TickedScanPoll({ nowMs: NOW }))
						s.resolve(PollRepoScans, Component.noop)
					}
					poll()
					s.loadFailed(
						"repositories",
						toLoadFailure(new RepoScanPersistenceError({ message: "down" })),
					)
					s.expect(repositories).toExist()
					s.expect(Locator.text("Couldn't load secret scans")).toBeAbsent()
					poll()
					s.loadFailed("repositories", { ...forbiddenFailure, type: "permission_error" })
					s.expect(repositories).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a pending scan stops polling after five minutes
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storied()
					s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS }))
					s.resolve(RequestRepoScan, { queued: true })
					s.resolve(ShowToast, Component.noop)
					s.send(Msg.TickedScanPoll({ nowMs: NOW + 301_000 })).expectNone()
					assert.deepStrictEqual(s.model.pendingScans, [])
				}),
			),
		).resolves.toBeUndefined()

		// a refused Scan now says why and leaves nothing pending
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storied()
					s.send(Msg.ClickedScanNow({ repositoryId: PAYMENTS }))
					const failure = toLoadFailure(
						new RepoScanConflictError({
							message:
								"This repository was scanned moments ago. Try again in a couple of minutes.",
							reason: "cooldown",
						}),
					)
					s.fail(RequestRepoScan, failure)
					s.expectExact(ShowToast)
					expect(argsFor(s, "app/ShowToast")).toMatchObject({
						type: "error",
						title: "Scan not started",
						description:
							"This repository was scanned moments ago. Try again in a couple of minutes.",
					})
					s.resolve(ShowToast, Component.noop)
					assert.deepStrictEqual([s.model.pendingScans, s.model.requestingScans], [[], []])
				}),
			),
		).resolves.toBeUndefined()

		// without a repository sandbox there is no Scan now, and the page says results are not updated
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ repositories: noSandboxOf(NOW) })
					s.expect(HtmlLocator.role("button", { name: "Scan now" })).toBeAbsent()
					s.expect(
						Locator.text(
							"Repository scans do not run on this deployment, so these results are not updated.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("secret scans that left history unread say so and the footnote says only the tracked branch is scanned", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ repositories: partialScansOf(NOW) })
					s.expect(inRepositories(Locator.text("history too large to scan fully"))).toExist()
					s.expect(inRepositories(Locator.text("more secrets than a scan keeps"))).toExist()
					s.expect(inRepositories(Locator.text("secret scan paused"))).toExist()
				}),
			),
		).resolves.toBeUndefined()

		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ kind: "misconfiguration" })
					s.expect(
						Locator.text("other branches and pull requests are not scanned", { exact: false }),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

const openSheet = (findingId = FINDING_IDS.awsKey): Partial<RepoScanModel> => ({
	selectedId: findingId,
	isSheetOpen: true,
})

it("security repository scan finding sheet", async () => {
	// a secret's sheet says to rotate it and links the file at the commit that added it
	await expect(
		run(
			Effect.gen(function* () {
				const finding = Arr.getUnsafe(secretsOf(NOW).findings, 0)
				const s = yield* drawn({}, openSheet())
				s.expect(HtmlLocator.role("dialog")).toExist()
				s.expect(Locator.text("Revoke and rotate the credential", { exact: false })).toExist()
				s.expect(HtmlLocator.role("link", { name: "config/deploy.env:3" })).toHaveAttribute(
					"href",
					fileHrefOf(finding) ?? "",
				)
				s.expect(HtmlLocator.role("button", { name: "Accept risk" })).toExist()
				expect(fileHrefOf(finding)).toBe(
					`https://github.com/acme/payments-api/blob/${finding.commitSha}/config/deploy.env#L3`,
				)
			}),
		),
	).resolves.toBeUndefined()

	// a misconfiguration's sheet shows the resolution and links the check
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn({ kind: "misconfiguration" }, openSheet(FINDING_IDS.publicBucket))
				s.expect(Locator.text("Enable blocking any PUT calls with a public ACL specified.")).toExist()
				s.expect(HtmlLocator.role("link", { name: "AWS-0086" })).toHaveAttribute(
					"href",
					"https://avd.aquasec.com/misconfig/aws-0086",
				)
			}),
		),
	).resolves.toBeUndefined()

	// clicking a finding opens its sheet with a fresh reason
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				s.send(Msg.ChangedReason({ value: "stale" }))
				s.send(Msg.ClickedFinding({ findingId: FINDING_IDS.awsKey }))
				assert.deepStrictEqual(
					[s.model.selectedId, s.model.isSheetOpen, s.model.reason.value],
					[FINDING_IDS.awsKey, true, ""],
				)
				s.send(Msg.ClosedSheet())
				assert.isFalse(s.model.isSheetOpen)
			}),
		),
	).resolves.toBeUndefined()

	// Dismiss needs a reason, then writes the status with it
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* storied()
				s.send(Msg.ClickedFinding({ findingId: FINDING_IDS.awsKey }))
				s.send(Msg.ClickedTriage({ status: "dismissed" })).expectNone()
				const refused = yield* drawn({}, { ...openSheet(), isReasonSubmitted: true })
				refused.expect(Locator.text("Add a reason. It is shown on the finding.")).toExist()
				s.send(Msg.ChangedReason({ value: "Revoked on 11-20" }))
				s.send(Msg.ClickedTriage({ status: "dismissed" })).expectExact(UpdateRepoScanFinding)
				expect(argsFor(s, "repoScan/Triage")).toEqual({
					findingId: FINDING_IDS.awsKey,
					status: "dismissed",
					reason: "Revoked on 11-20",
				})
				s.fail(UpdateRepoScanFinding, forbiddenFailure)
				s.expectExact(ShowToast)
				expect(argsFor(s, "app/ShowToast")).toMatchObject({
					type: "error",
					title: forbiddenFailure.title,
					description: forbiddenFailure.message,
				})
				s.resolve(ShowToast, Component.noop)
				assert.isNull(s.model.savingStatus)
			}),
		),
	).resolves.toBeUndefined()

	// a dismissed finding shows its reason and is reopened without one
	await expect(
		run(
			Effect.gen(function* () {
				const sheet = yield* drawn({}, { status: "dismissed", ...openSheet(FINDING_IDS.privateKey) })
				sheet
					.expect(Locator.text("Throwaway key for the TLS test fixtures, never used outside CI."))
					.toExist()
				sheet.expect(HtmlLocator.role("button", { name: "Reopen" })).toExist()
				const s = yield* storied()
				s.send(Msg.ClickedFinding({ findingId: FINDING_IDS.privateKey }))
				s.send(Msg.ClickedTriage({ status: "open" })).expectExact(UpdateRepoScanFinding)
				expect(argsFor(s, "repoScan/Triage")).toEqual({
					findingId: FINDING_IDS.privateKey,
					status: "open",
					reason: "",
				})
				s.fail(UpdateRepoScanFinding, forbiddenFailure)
				s.resolve(ShowToast, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// a saved triage says what changed and clears the reason
	await expect(
		run(
			Effect.gen(function* () {
				const finding = Arr.getUnsafe(secretsOf(NOW).findings, 0)
				const s = yield* storied()
				s.send(Msg.ClickedFinding({ findingId: FINDING_IDS.awsKey }))
				s.send(Msg.ChangedReason({ value: "Test account" }))
				s.send(Msg.ClickedTriage({ status: "accepted_risk" })).expectExact(UpdateRepoScanFinding)
				s.resolve(UpdateRepoScanFinding, { ...finding, status: "accepted_risk" })
				s.expectExact(ShowToast)
				expect(argsFor(s, "app/ShowToast")).toMatchObject({ title: "Marked accepted risk" })
				s.resolve(ShowToast, Component.noop)
				assert.deepStrictEqual([s.model.reason.value, s.model.savingStatus], ["", null])
			}),
		),
	).resolves.toBeUndefined()
})
