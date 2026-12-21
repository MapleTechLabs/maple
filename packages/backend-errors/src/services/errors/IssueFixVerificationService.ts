import { randomUUID } from "node:crypto"
import {
	type ActorDocument,
	type ActorId,
	type ErrorIssuePullRequestId,
	ErrorIssuePullRequestId as ErrorIssuePullRequestIdSchema,
	ErrorIssuePullRequestDocument,
	ErrorIssuePullRequestInvalidError,
	ErrorIssuePullRequestNotFoundError,
	ErrorIssuePullRequestsResponse,
	type ErrorIssueId,
	ErrorIssueNotFoundError,
	ErrorIssueVerificationsResponse,
	ErrorPersistenceError,
	extractIssueIdsFromText,
	type OrgId,
	parsePullRequestUrl,
	type PullRequestLinkSource,
	type PullRequestLinkState,
	type VerificationVerdict,
} from "@maple/domain/http"
import { ErrorIssueId as ErrorIssueIdSchema, type InvestigationId } from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ErrorIssuePullRequests,
	ErrorIssues,
	ErrorIssueVerifications,
	type ErrorIssuePullRequestRow,
	type ErrorIssueVerificationRow,
} from "@maple/db/tables"
import { DateTime, Array as Arr, Clock, Context, Effect, Layer, Option, Schema, String as Str } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { ErrorActorsService } from "./ErrorActorsService"
import { ErrorIssueWorkflowService } from "./ErrorIssueWorkflowService"
import { PullRequestLookup } from "./PullRequestLookup"
import { PullRequestLookupLive } from "./pull-request-lookup-live"
import { makeErrorDatabaseExecute } from "./error-persistence"
import type { ErrorTickScanRow } from "./error-tick-persistence"
import { makeFixVerificationWindows } from "./fix-verification-windows"

export { occurrenceRatePerHour, hasPostMergeVersion } from "./fix-verification-windows"

const decodePullRequestIdSync = Schema.decodeUnknownSync(ErrorIssuePullRequestIdSchema)
const decodeIssueId = Schema.decodeUnknownOption(ErrorIssueIdSchema)
const decodeDateTimeSync = Schema.decodeUnknownSync(ErrorIssuePullRequestDocument.fields.createdAt)

export interface PullRequestEventInput {
	readonly orgId: OrgId
	readonly provider: "github"
	readonly externalRepoId: string
	readonly repoFullName: string
	readonly number: number
	readonly action: "opened" | "edited" | "reopened" | "closed" | "synchronize" | "ready_for_review"
	readonly url: string
	readonly title: string | null
	readonly body: string | null
	readonly authorLogin: string | null
	readonly merged: boolean
	readonly mergeCommitSha: string | null
	readonly mergedAtMs: number | null
	/** The provider's `updated_at` for the PR, when the event carried one. */
	readonly providerUpdatedAtMs?: number | null
	/** The provider's own open/closed state, when the event carried one. */
	readonly prState?: "open" | "closed"
}

export interface PullRequestEventOutcome {
	readonly linksAutoCreated: number
	readonly verificationsOpened: number
	readonly linksUpdated: number
}

export interface IssueFixVerificationServiceApi {
	readonly listPullRequests: (
		orgId: OrgId,
		issueId: ErrorIssueId,
	) => Effect.Effect<ErrorIssuePullRequestsResponse, ErrorPersistenceError | ErrorIssueNotFoundError>
	readonly linkPullRequest: (
		orgId: OrgId,
		actorId: ActorId | null,
		issueId: ErrorIssueId,
		url: string,
		source: PullRequestLinkSource,
	) => Effect.Effect<
		ErrorIssuePullRequestDocument,
		ErrorPersistenceError | ErrorIssueNotFoundError | ErrorIssuePullRequestInvalidError
	>
	readonly unlinkPullRequest: (
		orgId: OrgId,
		actorId: ActorId | null,
		issueId: ErrorIssueId,
		pullRequestId: ErrorIssuePullRequestId,
	) => Effect.Effect<
		ErrorIssuePullRequestsResponse,
		ErrorPersistenceError | ErrorIssueNotFoundError | ErrorIssuePullRequestNotFoundError
	>
	readonly listVerifications: (
		orgId: OrgId,
		issueId: ErrorIssueId,
	) => Effect.Effect<ErrorIssueVerificationsResponse, ErrorPersistenceError | ErrorIssueNotFoundError>
	/** Webhook entry point. Never fails the delivery on a per-issue problem. */
	readonly onPullRequestEvent: (
		input: PullRequestEventInput,
	) => Effect.Effect<PullRequestEventOutcome, ErrorPersistenceError>
	/**
	 * The error tick's short-circuit: an occurrence from a build that postdates the
	 * merge refutes the fix immediately, without waiting out the window or spending
	 * an agent pass.
	 */
	readonly refuteOnPostMergeOccurrence: (
		orgId: OrgId,
		issueId: ErrorIssueId,
		observed: Pick<ErrorTickScanRow, "serviceVersions" | "firstSeenMs">,
		nowMs: number,
	) => Effect.Effect<boolean, ErrorPersistenceError>
	/**
	 * Verifications whose agent run has finished, paired with the outcome of that
	 * run. Read by the tick to settle the verdict.
	 */
	readonly settledRuns: (limit: number) => Effect.Effect<
		ReadonlyArray<{
			readonly verification: ErrorIssueVerificationRow
			readonly investigationStatus: string
			readonly summary: string | null
		}>,
		ErrorPersistenceError
	>
	/** Verifications whose window has closed and which are ready for a verdict. */
	readonly dueVerifications: (
		nowMs: number,
		limit: number,
	) => Effect.Effect<ReadonlyArray<ErrorIssueVerificationRow>, ErrorPersistenceError>
	readonly markRunning: (
		row: ErrorIssueVerificationRow,
		investigationId: InvestigationId | null,
		nowMs: number,
	) => Effect.Effect<boolean, ErrorPersistenceError>
	/**
	 * Settle a live row whose issue or pull request link no longer exists. There is
	 * nothing left to judge, and left `waiting` it would be re-examined every tick.
	 */
	readonly abandonVerification: (
		row: ErrorIssueVerificationRow,
		nowMs: number,
	) => Effect.Effect<void, ErrorPersistenceError>
	/**
	 * Send a row that cannot be read yet to the back of the due queue. Its window is
	 * left alone: an inconclusive verdict measures its retry from `verifyAfter`.
	 */
	readonly deferVerification: (
		row: ErrorIssueVerificationRow,
		nowMs: number,
	) => Effect.Effect<void, ErrorPersistenceError>
	readonly applyVerdict: (
		row: ErrorIssueVerificationRow,
		verdict: VerificationVerdict,
		note: string,
		nowMs: number,
	) => Effect.Effect<boolean, ErrorPersistenceError>
}

/**
 * How far back the repository suggester scans this org's pull-request links
 * looking for one in a connected repository. Bounded because it is the weakest
 * of the four signals — an org whose last few dozen links are all in repos it
 * has since disconnected does not get a suggestion, and that is the right answer.
 */
const RECENT_LINK_SCAN_LIMIT = 50

const make: Effect.Effect<
	IssueFixVerificationServiceApi,
	never,
	Database | Env | ErrorActorsService | ErrorIssueWorkflowService | PullRequestLookup
> = Effect.gen(function* () {
	const database = yield* Database
	const env = yield* Env
	const actors = yield* ErrorActorsService
	const workflow = yield* ErrorIssueWorkflowService
	const lookup = yield* PullRequestLookup
	const dbExecute = makeErrorDatabaseExecute(database, "IssueFixVerificationService")

	const newPullRequestId = () => decodePullRequestIdSync(randomUUID())

	const { openMergedVerifications, operations } = makeFixVerificationWindows(dbExecute, actors, workflow)
	const isoFromMs = (ms: number) => decodeDateTimeSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

	/**
	 * The one way a provider's view of a PR reaches its link rows, from a webhook or an attach.
	 * Merged is final, and a view older than the stored one (provider `updated_at`) is dropped.
	 */
	const applyPullRequestState = (
		pr: {
			readonly orgId: OrgId
			readonly provider: "github"
			readonly repoFullName: string
			readonly number: number
			/** Only this issue's link; every link to the PR when absent. */
			readonly issueId?: ErrorIssueId
		},
		seen: {
			readonly state: PullRequestLinkState
			readonly title: string | null
			readonly authorLogin: string | null
			readonly mergedAtMs: number | null
			readonly mergeCommitSha: string | null
			readonly providerUpdatedAtMs: number | null
			readonly externalRepoId?: string
		},
		nowMs: number,
	) => {
		const seenAt = seen.providerUpdatedAtMs
		const changed = dbExecute((db) =>
			db.run(
				PG.update(ErrorIssuePullRequests)
					.set({
						state: seen.state,
						title: seen.title,
						authorLogin: seen.authorLogin,
						mergedAt: seen.mergedAtMs,
						mergeCommitSha: seen.mergeCommitSha,
						...(seenAt === null ? undefined : { providerUpdatedAt: seenAt }),
						...Option.match(Option.fromUndefinedOr(seen.externalRepoId), {
							onNone: () => undefined,
							onSome: (externalRepoId) => ({ externalRepoId }),
						}),
						updatedAt: nowMs,
					})
					.where(($) => {
						const notOlder =
							seenAt === null
								? undefined
								: PG.or($.providerUpdatedAt.isNull(), $.providerUpdatedAt.lte(seenAt))
						return [
							$.orgId.eq(pr.orgId),
							$.provider.eq(pr.provider),
							$.repoFullName.eq(pr.repoFullName),
							$.number.eq(pr.number),
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(pr.issueId), (issueId) =>
									$.issueId.eq(issueId),
								),
							),
							// A merge always lands on an unmerged link; once merged, only a newer merged view does.
							seen.state === "merged"
								? Option.getOrUndefined(
										Option.map(Option.fromUndefinedOr(notOlder), (notOlder) =>
											PG.or($.state.neq("merged"), notOlder),
										),
									)
								: $.state.neq("merged"),
							seen.state === "merged" ? undefined : notOlder,
						]
					})
					.returning(($) => ({ id: $.id })),
			),
		)
		return Effect.map(changed, (rows) => rows.length)
	}

	const rowToDocument = (
		row: ErrorIssuePullRequestRow,
		actorMap: Map<ActorId, ActorDocument>,
	): ErrorIssuePullRequestDocument =>
		new ErrorIssuePullRequestDocument({
			id: row.id,
			issueId: row.issueId,
			provider: row.provider,
			repoFullName: row.repoFullName,
			number: row.number,
			url: row.url,
			title: row.title ?? null,
			authorLogin: row.authorLogin ?? null,
			state: row.state,
			mergedAt: row.mergedAt == null ? null : isoFromMs(row.mergedAt),
			mergeCommitSha: row.mergeCommitSha ?? null,
			linkSource: row.linkSource,
			linkedByActor: row.linkedByActorId == null ? null : (actorMap.get(row.linkedByActorId) ?? null),
			createdAt: isoFromMs(row.createdAt),
		})

	const selectLinks = (orgId: OrgId, issueId: ErrorIssueId) =>
		dbExecute((db) =>
			db.run(
				PG.from(ErrorIssuePullRequests)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId)])
					.orderBy(["createdAt", "desc"]),
			),
		)

	const hydrateLinks = Effect.fn("IssueFixVerificationService.hydrateLinks")(function* (
		orgId: OrgId,
		rows: ReadonlyArray<ErrorIssuePullRequestRow>,
		suggestedRepository: string | null = null,
	) {
		const actorIds = Array.from(
			new Set(Arr.flatMap(rows, (row) => (row.linkedByActorId == null ? [] : [row.linkedByActorId]))),
		)
		const actorMap = yield* actors.collectActorDocs(orgId, actorIds)
		return new ErrorIssuePullRequestsResponse({
			pullRequests: Arr.map(rows, (row) => rowToDocument(row, actorMap)),
			suggestedRepository,
		})
	})

	/**
	 * Which repository the attach-a-PR picker should open on.
	 *
	 * Four signals, strongest first, first hit wins — and every one of them is a
	 * Postgres read, deliberately. The exact answer would be to resolve the
	 * service's recent `vcs.ref.head.revision` values against `vcs_commits`, but
	 * that puts a warehouse query on the issue page to compute a *default* the user
	 * can override with one click. Not worth it.
	 *
	 * Signal 3 abstains when more than one repository matches the service name.
	 * A wrong preselection is worse than none: it is silent, and it is the kind of
	 * mistake somebody only notices after attaching the wrong PR.
	 */
	const suggestRepository = Effect.fn("IssueFixVerificationService.suggestRepository")(function* (
		orgId: OrgId,
		serviceName: string,
		existingLinks: ReadonlyArray<ErrorIssuePullRequestRow>,
	) {
		// 1. A PR already attached to this issue. The follow-up fix almost always
		// lands in the same repository as the first one.
		const alreadyLinked = existingLinks[0]?.repoFullName
		if (alreadyLinked !== undefined) return alreadyLinked

		const connected = yield* lookup.listRepositories(orgId)
		if (connected.length === 0) return null
		// 2. Nothing to choose between.
		if (connected.length === 1) return connected[0] ?? null

		// 3. The service name against the repository name.
		const normalize = (value: string) => Str.replace(/[^a-z0-9]/g, "")(Str.toLowerCase(value))
		const service = normalize(serviceName)
		if (service.length > 0) {
			const matches = Arr.filter(connected, (fullName) => {
				const name = normalize(Str.split("/")(fullName)[1] ?? fullName)
				if (name.length === 0) return false
				return name === service || Str.includes(service)(name) || Str.includes(name)(service)
			})
			if (matches.length === 1) return matches[0] ?? null
		}

		// 4. Wherever this org's fixes have most recently been landing.
		const recent = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssuePullRequests)
					.select("repoFullName")
					.where(($) => [$.orgId.eq(orgId)])
					.orderBy(($) => [[$.createdAt, "desc"]])
					.limit(RECENT_LINK_SCAN_LIMIT),
			),
		)
		const connectedSet = new Set(connected)
		for (const row of recent) {
			if (connectedSet.has(row.repoFullName)) return row.repoFullName
		}

		return null
	})

	const listPullRequests: IssueFixVerificationServiceApi["listPullRequests"] = Effect.fn(
		"IssueFixVerificationService.listPullRequests",
	)(function* (orgId, issueId) {
		const issue = yield* workflow.requireIssue(orgId, issueId)
		const rows = yield* selectLinks(orgId, issueId)
		const suggested = yield* suggestRepository(orgId, issue.serviceName, rows)
		return yield* hydrateLinks(orgId, rows, suggested)
	})

	/**
	 * Insert-or-return the link row. Idempotent on the unique
	 * `(org, issue, provider, repo, number)` index because three independent paths
	 * create the same link — `propose_fix`, the manual dialog, and the webhook's
	 * body scan — and two of them can race on a single PR.
	 */
	const upsertLink = Effect.fn("IssueFixVerificationService.upsertLink")(function* (input: {
		readonly orgId: OrgId
		readonly issueId: ErrorIssueId
		readonly actorId: ActorId | null
		readonly source: PullRequestLinkSource
		readonly provider: "github"
		readonly repoFullName: string
		readonly number: number
		readonly url: string
		readonly title?: string | null
		readonly authorLogin?: string | null
		readonly externalRepoId?: string | null
		/** The PR's real state when the caller already knows it. Defaults to `open`. */
		readonly state?: PullRequestLinkState
		readonly mergedAtMs?: number | null
		readonly mergeCommitSha?: string | null
		readonly providerUpdatedAtMs?: number | null
		readonly nowMs: number
	}) {
		const now = input.nowMs
		yield* dbExecute((db) =>
			db.run(
				PG.insertInto(ErrorIssuePullRequests)
					.values({
						id: newPullRequestId(),
						orgId: input.orgId,
						issueId: input.issueId,
						provider: input.provider,
						externalRepoId: input.externalRepoId ?? null,
						repoFullName: input.repoFullName,
						number: input.number,
						url: input.url,
						title: input.title ?? null,
						authorLogin: input.authorLogin ?? null,
						state: input.state ?? "open",
						mergedAt: input.mergedAtMs ?? null,
						mergeCommitSha: input.mergeCommitSha ?? null,
						providerUpdatedAt:
							input.state === undefined ? null : (input.providerUpdatedAtMs ?? null),
						linkSource: input.source,
						linkedByActorId: input.actorId,
						createdAt: now,
						updatedAt: now,
					})
					.onConflictDoNothing({
						target: ["orgId", "issueId", "provider", "repoFullName", "number"],
					}),
			),
		)

		// A caller that resolved the PR's real state applies it to the existing row
		// too, not just the one it may have just inserted. Re-attaching a PR is then
		// a repair for a link whose `pull_request` webhook was missed or never sent:
		// without this the conflict path would leave a merged PR recorded as `open`
		// forever, since the insert wrote nothing. Guarded like the webhook, so a summary read before
		// a merge landed cannot move the link back to open.
		if (input.state !== undefined) {
			yield* applyPullRequestState(
				input,
				{
					state: input.state,
					title: input.title ?? null,
					authorLogin: input.authorLogin ?? null,
					mergedAtMs: input.mergedAtMs ?? null,
					mergeCommitSha: input.mergeCommitSha ?? null,
					providerUpdatedAtMs: input.providerUpdatedAtMs ?? null,
				},
				now,
			)
		}

		// Read back rather than trusting a driver write-result shape, and because on
		// a conflict the insert wrote nothing and the existing row is what callers need.
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssuePullRequests)
					.select()
					.where(($) => [
						$.orgId.eq(input.orgId),
						$.issueId.eq(input.issueId),
						$.provider.eq(input.provider),
						$.repoFullName.eq(input.repoFullName),
						$.number.eq(input.number),
					])
					.limit(1),
			),
		)
		return rows[0] ?? null
	})

	const linkPullRequest: IssueFixVerificationServiceApi["linkPullRequest"] = Effect.fn(
		"IssueFixVerificationService.linkPullRequest",
	)(function* (orgId, actorId, issueId, url, source) {
		yield* workflow.requireIssue(orgId, issueId)
		const parsed = parsePullRequestUrl(url)
		if (parsed === null) {
			return yield* new ErrorIssuePullRequestInvalidError({
				message: "Not a recognizable GitHub pull request URL",
				rawUrl: url,
			})
		}
		const nowMs = yield* Clock.currentTimeMillis

		// Ask the provider what this PR actually is, before storing it. Without
		// this the row goes in as `title: null, state: "open"` and stays that way
		// until a webhook happens to arrive — which for a PR that merged BEFORE it
		// was attached is never, because GitHub does not redeliver a past `closed`
		// event. Best-effort by construction: the port answers `Option.none` for an
		// unconnected repo or an unreachable provider, and the link is stored
		// unenriched exactly as it was before.
		const summary = yield* lookup.fetch(orgId, parsed.repoFullName, parsed.number)
		yield* Effect.annotateCurrentSpan({
			"vcs.pull_request.hydrated": Option.isSome(summary),
			...(Option.isSome(summary) ? { "vcs.pull_request.state": summary.value.state } : undefined),
		})

		const row = yield* upsertLink({
			orgId,
			issueId,
			actorId,
			source,
			provider: parsed.provider,
			repoFullName: parsed.repoFullName,
			number: parsed.number,
			url: parsed.url,
			...(Option.isSome(summary)
				? {
						title: summary.value.title,
						authorLogin: summary.value.authorLogin,
						state: summary.value.state,
						mergedAtMs: summary.value.mergedAtMs,
						mergeCommitSha: summary.value.mergeCommitSha,
						// The lookup answers 0 for a timestamp it could not read.
						providerUpdatedAtMs: summary.value.updatedAtMs > 0 ? summary.value.updatedAtMs : null,
					}
				: undefined),
			nowMs,
		})
		if (row === null) {
			// Not an invalid URL: it parsed above. The insert-and-read-back found
			// no row, which is a persistence anomaly: reporting it as a 400 would tell
			// the caller their well-formed URL was unrecognizable, and because the
			// invalid-URL tag is an anticipated error its span exception is suppressed,
			// so the anomaly would vanish from error dashboards entirely.
			return yield* new ErrorPersistenceError({
				message: "Pull request link could not be stored",
				cause: `upsert returned no row for ${parsed.url}`,
			})
		}
		yield* workflow.recordEvent(orgId, issueId, actorId, "pr_linked", {
			payload: {
				pullRequestId: row.id,
				url: row.url,
				repoFullName: row.repoFullName,
				number: row.number,
				source,
			},
			timestamp: nowMs,
		})

		// The PR had already merged by the time somebody attached it — the normal
		// human order of operations. GitHub will not redeliver the `closed` event
		// that would have opened the verification window, so open it here or the
		// issue waits in `in_review` for a webhook that is never coming.
		if (row.state === "merged") {
			yield* openMergedVerifications(orgId, [row], nowMs)
		}

		const response = yield* hydrateLinks(orgId, [row])
		const document = response.pullRequests[0]
		if (document === undefined) {
			// Same reasoning as the store path above: the link exists, hydration lost it.
			return yield* new ErrorPersistenceError({
				message: "Pull request link could not be rendered",
				cause: `hydrate returned no document for pull request ${row.id}`,
			})
		}
		return document
	})

	const unlinkPullRequest: IssueFixVerificationServiceApi["unlinkPullRequest"] = Effect.fn(
		"IssueFixVerificationService.unlinkPullRequest",
	)(function* (orgId, actorId, issueId, pullRequestId) {
		yield* workflow.requireIssue(orgId, issueId)
		const existing = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorIssuePullRequests)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId), $.id.eq(pullRequestId)])
					.limit(1),
			),
		)
		const row = existing[0]
		if (row === undefined) {
			return yield* new ErrorIssuePullRequestNotFoundError({
				message: "Pull request link not found on this issue",
				pullRequestId,
			})
		}
		const nowMs = yield* Clock.currentTimeMillis
		// Abandon any verification riding on this link: without the PR there is
		// nothing left to verify, and a live row would keep the issue pinned in
		// `verifying` with no way out.
		yield* dbExecute((db) =>
			db.run(
				PG.update(ErrorIssueVerifications)
					.set({ status: "abandoned", updatedAt: nowMs })
					.where(($) => [
						$.orgId.eq(orgId),
						$.pullRequestId.eq(pullRequestId),
						$.status.in_("waiting", "running"),
					]),
			),
		)
		yield* dbExecute((db) =>
			db.run(
				PG.deleteFrom(ErrorIssuePullRequests).where(($) => [
					$.orgId.eq(orgId),
					$.issueId.eq(issueId),
					$.id.eq(pullRequestId),
				]),
			),
		)
		yield* workflow.recordEvent(orgId, issueId, actorId, "pr_unlinked", {
			payload: { pullRequestId, url: row.url, repoFullName: row.repoFullName, number: row.number },
			timestamp: nowMs,
		})
		const remaining = yield* selectLinks(orgId, issueId)
		return yield* hydrateLinks(orgId, remaining)
	})

	const selectPullRequestLinks = (pr: PullRequestEventInput) =>
		dbExecute((db) =>
			db.run(
				PG.from(ErrorIssuePullRequests)
					.select()
					.where(($) => [
						$.orgId.eq(pr.orgId),
						$.provider.eq(pr.provider),
						$.repoFullName.eq(pr.repoFullName),
						$.number.eq(pr.number),
					]),
			),
		)

	const onPullRequestEvent: IssueFixVerificationServiceApi["onPullRequestEvent"] = Effect.fn(
		"IssueFixVerificationService.onPullRequestEvent",
	)(function* (input) {
		const nowMs = yield* Clock.currentTimeMillis

		// Auto-link: a PR whose title or body names a Maple issue links itself.
		// Runs on every action, not just `opened` — a description edited after the
		// fact is the common case, and `upsertLink` makes repeats free.
		const referenceText = Arr.join([input.title ?? "", input.body ?? ""], "\n")
		const referencedIds = extractIssueIdsFromText(referenceText, env.MAPLE_APP_BASE_URL)
		const autoLinked = yield* Effect.forEach(referencedIds, (rawId) =>
			Effect.gen(function* () {
				const decoded = decodeIssueId(rawId)
				if (Option.isNone(decoded)) return false
				const issueId = decoded.value
				// Confirm the issue exists in THIS org before linking. A PR body is
				// attacker-influenced text, so a well-formed id from another tenant must
				// not create a cross-org link.
				const issueRows = yield* dbExecute((db) =>
					db.run(
						PG.from(ErrorIssues)
							.select()
							.where(($) => [$.orgId.eq(input.orgId), $.id.eq(issueId)])
							.limit(1),
					),
				)
				if (issueRows[0] === undefined) return false
				const created = yield* upsertLink({
					orgId: input.orgId,
					issueId,
					actorId: null,
					source: "auto",
					provider: input.provider,
					repoFullName: input.repoFullName,
					number: input.number,
					url: input.url,
					title: input.title,
					authorLogin: input.authorLogin,
					externalRepoId: input.externalRepoId,
					nowMs,
				})
				if (created === null || created.createdAt !== nowMs) return false
				yield* workflow.recordEvent(input.orgId, issueId, null, "pr_linked", {
					payload: {
						pullRequestId: created.id,
						url: created.url,
						repoFullName: created.repoFullName,
						number: created.number,
						source: "auto",
					},
					timestamp: nowMs,
				})
				return true
			}),
		)
		const linksAutoCreated = Arr.filter(autoLinked, Boolean).length

		// Every link pointing at this PR, however it was created.
		const links = yield* selectPullRequestLinks(input)
		if (links.length === 0) {
			return { linksAutoCreated, verificationsOpened: 0, linksUpdated: 0 }
		}

		// `closed` on GitHub covers both outcomes; `merged` is what separates them.
		// The PR's own state wins over the action: an `edited` on a closed PR keeps it closed.
		const nextState: PullRequestLinkState = input.merged
			? "merged"
			: (input.prState ?? (input.action === "closed" ? "closed" : "open"))
		// A stale or out-of-order delivery (a non-merge after the merge, a `closed` older than a
		// `reopened`) changes nothing: the merge metadata a verification window opened from stays.
		const linksUpdated = yield* applyPullRequestState(
			input,
			{
				state: nextState,
				title: input.title ?? null,
				authorLogin: input.authorLogin ?? null,
				mergedAtMs: input.mergedAtMs,
				mergeCommitSha: input.mergeCommitSha,
				providerUpdatedAtMs: input.providerUpdatedAtMs ?? null,
				externalRepoId: input.externalRepoId,
			},
			nowMs,
		)

		if (!input.merged) {
			return { linksAutoCreated, verificationsOpened: 0, linksUpdated }
		}

		// Re-read so each verification opens from the merge as stored, even when this
		// delivery changed nothing (a retry after a verification insert failed).
		const merged = yield* selectPullRequestLinks(input)
		const verificationsOpened = yield* openMergedVerifications(
			input.orgId,
			Arr.filter(merged, (link) => link.state === "merged"),
			nowMs,
		)

		return { linksAutoCreated, verificationsOpened, linksUpdated }
	})

	return {
		listPullRequests,
		linkPullRequest,
		unlinkPullRequest,
		onPullRequestEvent,
		...operations,
	} satisfies IssueFixVerificationServiceApi
})

export class IssueFixVerificationService extends Context.Service<
	IssueFixVerificationService,
	IssueFixVerificationServiceApi
>()("@maple/backend/services/errors/IssueFixVerificationService", { make }) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(ErrorActorsService.layer, ErrorIssueWorkflowService.layer, PullRequestLookupLive),
		),
	)
}
