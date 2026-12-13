import { EdgeCacheService } from "@maple/cache"
import {
	CommitUpsertInput,
	GitCommitSha,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsUpstreamError,
	isInstallationProcessable,
	type OrgId,
	type VcsCommit,
	type VcsInstallation,
	VcsCommitNotFoundError,
	VcsCommitShaInvalidError,
	VcsProviderId,
	type VcsRepo,
	VcsRepositoryId,
} from "@maple/domain/http"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Deferred,
	Duration,
	Effect,
	Layer,
	Option,
	Order,
	Ref,
	Result,
	Schema,
} from "effect"
import { AfterResponse, runAfterResponse } from "@maple/backend/platform/after-response"
import type { VcsProviderClient } from "./VcsProviderClient"
import { VcsProviderRegistry } from "./VcsProviderRegistry"
import { VcsRepository } from "./VcsRepository"

// Resolves a commit by SHA for the dashboard's hover card — entirely vendor-
// agnostic. It only ever talks to `VcsRepository` (storage) and a
// `VcsProviderClient` obtained from the registry; it never imports a provider
// module. Adding a provider needs no change here.
//
// The SHA comes from telemetry (`vcs.ref.head.revision`) and carries no repo
// association, so resolution is by SHA across the whole org:
//   1. stored?  → return the DB row (the common, fast path)
//   2. cached?  → a shared edge-cache answer from an earlier probe
//   3. else     → probe the most active repos via `provider.fetchCommit`, bounded
//                 by a repo cap and a deadline, and remember the answer

/** Edge-cache bucket for probe answers, keyed `orgId:sha`, shared across isolates. */
const PROBE_CACHE_BUCKET = "vcs-commit-probe"
/** A definitive miss (or a found commit waiting to be stored): stored SHAs win anyway. */
const PROBE_ANSWER_TTL_S = Num.multiply(15, 60)
/** A miss cut short by the deadline or by provider errors: a retry may still find it. */
const PROBE_INCONCLUSIVE_TTL_S = Num.multiply(2, 60)

/** Most repos one probe asks; an unknown SHA used to walk every repo (277 calls). */
const PROBE_REPO_CAP = 40
const PROBE_CONCURRENCY = 8
const PROBE_DEADLINE = Duration.seconds(8)
/** Repos are probed newest-activity first; older commits than this do not rank a repo. */
const PROBE_ACTIVITY_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(90, 24), 60), 60), 1000)

const ProbeCacheEntry = Schema.Union([
	Schema.TaggedStruct("missing", {}),
	Schema.TaggedStruct("found", {
		repositoryId: VcsRepositoryId,
		repoFullName: Schema.String,
		provider: VcsProviderId,
		commit: CommitUpsertInput,
	}),
])
type ProbeCacheEntry = typeof ProbeCacheEntry.Type
const decodeProbeCacheEntry = Schema.decodeUnknownOption(ProbeCacheEntry)

interface VcsCommitDetail {
	readonly provider: VcsProviderId
	readonly sha: GitCommitSha
	readonly message: string
	readonly authorName: string | null
	readonly authorEmail: string | null
	readonly authorLogin: string | null
	readonly authorAvatarUrl: string | null
	readonly authoredAt: number | null
	readonly committedAt: number
	readonly htmlUrl: string
	readonly repoFullName: string
	readonly resolved: "stored" | "fetched"
}

export interface VcsCommitServiceApi {
	readonly resolveCommitDetail: (
		orgId: OrgId,
		sha: string,
	) => Effect.Effect<
		VcsCommitDetail,
		| VcsCommitShaInvalidError
		| VcsCommitNotFoundError
		| IntegrationsNotConnectedError
		| IntegrationsUpstreamError
		| IntegrationsPersistenceError
	>
	/**
	 * Resolve many SHAs at once for list views (the services table renders one
	 * deploy row per service/environment). Stored and cached SHAs come back now;
	 * the rest are probed inline, or with `probe: "deferred"` after the response so a
	 * later request finds them. Unresolved SHAs are omitted rather than failing the batch.
	 */
	readonly resolveCommitDetails: (
		orgId: OrgId,
		shas: ReadonlyArray<string>,
		opts?: { readonly probe?: "inline" | "deferred" },
	) => Effect.Effect<ReadonlyArray<VcsCommitDetail>, IntegrationsPersistenceError>
	/**
	 * The commits between two deploys, from stored commits only: both ends must be
	 * stored in the same repo, otherwise the range reads `unavailable`.
	 */
	readonly resolveCommitRanges: (
		orgId: OrgId,
		ranges: ReadonlyArray<{ readonly base: string; readonly head: string }>,
		opts: { readonly limit: number },
	) => Effect.Effect<ReadonlyArray<VcsCommitRangeDetail>, IntegrationsPersistenceError>
}

export interface VcsCommitRangeDetail {
	readonly base: string
	readonly head: string
	readonly status: "resolved" | "unavailable"
	readonly repoFullName: string
	/** Commits after `base` up to and including `head`. A lower bound when `truncated`. */
	readonly totalCount: number
	/** Newest first, at most the requested limit. */
	readonly commits: ReadonlyArray<VcsCommitDetail>
	readonly truncated: boolean
}

/** Rows read per repo for one batch of ranges; a week of busy deploys fits well inside. */
const RANGE_WINDOW_LIMIT = 1000

/** How many unknown SHAs one bulk request probes. */
const BULK_PROBE_LIMIT = 8
const BULK_PROBE_CONCURRENCY = 4
// A timed-out read is a miss that costs up to 40 provider calls, so wait longer than the 40 ms default.
const PROBE_CACHE_READ_TIMEOUT_MS = 250

// Storage / decode errors all carry a `message`; collapse them to the
// persistence error the HTTP layer speaks.
const asPersistence = <A, E extends { readonly message: string }>(
	eff: Effect.Effect<A, E>,
): Effect.Effect<A, IntegrationsPersistenceError> =>
	eff.pipe(Effect.mapError((error) => new IntegrationsPersistenceError({ message: error.message })))

const decodeSha = Schema.decodeUnknownEffect(GitCommitSha)

const detailFromCommit = (commit: VcsCommit, repoFullName: string): VcsCommitDetail => ({
	provider: commit.provider,
	sha: commit.sha,
	message: commit.message,
	authorName: commit.authorName,
	authorEmail: commit.authorEmail,
	authorLogin: commit.authorLogin,
	authorAvatarUrl: commit.authorAvatarUrl,
	authoredAt: commit.authoredAt,
	committedAt: commit.committedAt,
	htmlUrl: commit.htmlUrl,
	repoFullName,
	resolved: "stored",
})

const detailFromInput = (
	input: CommitUpsertInput,
	repository: { readonly provider: VcsProviderId; readonly fullName: string },
	sha: GitCommitSha,
): VcsCommitDetail => ({
	provider: repository.provider,
	sha,
	message: input.message,
	authorName: input.authorName,
	authorEmail: input.authorEmail,
	authorLogin: input.authorLogin,
	authorAvatarUrl: input.authorAvatarUrl,
	authoredAt: input.authoredAt,
	committedAt: input.committedAt,
	htmlUrl: input.htmlUrl,
	repoFullName: repository.fullName,
	resolved: "fetched",
})

/** One repository a probe may ask, with the provider client of its installation. */
interface ProbeCandidate {
	readonly installation: VcsInstallation
	readonly provider: VcsProviderClient
	readonly repository: VcsRepo
}

interface CommitProbeHit {
	readonly normalized: CommitUpsertInput
	readonly repository: VcsRepo
}

type ProbeResult =
	| { readonly _tag: "resolved"; readonly hit: CommitProbeHit; readonly reposProbed: number }
	| {
			readonly _tag: "missing"
			readonly outcome: "not_found" | "probe_budget" | "probe_errors"
			readonly reposProbed: number
			readonly ttlSeconds: number
	  }

const notFound = (sha: GitCommitSha) =>
	new VcsCommitNotFoundError({ message: "No connected repository contains this commit.", sha })

export class VcsCommitService extends Context.Service<VcsCommitService, VcsCommitServiceApi>()(
	"@maple/backend/services/vcs/VcsCommitService",
	{
		make: Effect.gen(function* () {
			const repo = yield* VcsRepository
			const registry = yield* VcsProviderRegistry
			const edgeCache = yield* EdgeCacheService

			// A cache read that fails or no longer decodes is a miss: the probe answers instead.
			const readProbeCache = (orgId: OrgId, sha: GitCommitSha) =>
				edgeCache
					.rawGetDetailed<unknown>(PROBE_CACHE_BUCKET, `${orgId}:${sha}`, {
						readTimeoutMs: PROBE_CACHE_READ_TIMEOUT_MS,
					})
					.pipe(
						Effect.map((read) =>
							Option.flatMap(read.value, (value) => decodeProbeCacheEntry(value)),
						),
						Effect.orElseSucceed(() => Option.none<ProbeCacheEntry>()),
					)

			const writeProbeCache = (orgId: OrgId, sha: GitCommitSha, result: ProbeResult) =>
				edgeCache
					.rawPut(
						PROBE_CACHE_BUCKET,
						`${orgId}:${sha}`,
						result._tag === "resolved"
							? ({
									_tag: "found",
									repositoryId: result.hit.repository.id,
									repoFullName: result.hit.repository.fullName,
									provider: result.hit.repository.provider,
									commit: result.hit.normalized,
								} satisfies ProbeCacheEntry)
							: ({ _tag: "missing" } satisfies ProbeCacheEntry),
						result._tag === "resolved" ? PROBE_ANSWER_TTL_S : result.ttlSeconds,
					)
					.pipe(Effect.ignore)

			// Persist best-effort: a write failure must not fail the read.
			const persistBestEffort = (
				orgId: OrgId,
				sha: GitCommitSha,
				repository: VcsRepo,
				commit: CommitUpsertInput,
			) =>
				asPersistence(repo.upsertCommits(repository, [commit])).pipe(
					Effect.as(true),
					Effect.catch((e) =>
						Effect.logWarning("[VCS] Resolved commit but failed to persist it").pipe(
							Effect.annotateLogs({
								orgId,
								"vcs.commit.sha": sha,
								"vcs.commit.reason": "persist_failed",
								error: e.message,
							}),
							Effect.as(false),
						),
					),
				)

			// A commit found by a probe that ran after an earlier response, stored now. False when its
			// repository is gone (purged since): that answer no longer holds. A failed lookup keeps it.
			const persistCachedHit = (
				orgId: OrgId,
				sha: GitCommitSha,
				entry: Extract<ProbeCacheEntry, { readonly _tag: "found" }>,
			) =>
				asPersistence(repo.getRepositoryById(orgId, entry.repositoryId)).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.succeed(false),
							onSome: (repository) =>
								Effect.as(persistBestEffort(orgId, sha, repository, entry.commit), true),
						}),
					),
					Effect.orElseSucceed(() => true),
				)

			// The shared cache's answer for `sha`, with a hit stored now; none when unknown or stale.
			const readCachedAnswer = (orgId: OrgId, sha: GitCommitSha) =>
				readProbeCache(orgId, sha).pipe(
					Effect.flatMap(
						Option.match({
							onNone: () => Effect.succeedNone,
							onSome: (entry) =>
								entry._tag === "missing"
									? Effect.succeedSome(entry)
									: Effect.map(persistCachedHit(orgId, sha, entry), (live) =>
											live
												? Option.some<ProbeCacheEntry>(entry)
												: Option.none<ProbeCacheEntry>(),
										),
						}),
					),
				)

			// The org's unarchived active repos, most recent stored commit first. None: nothing connected.
			const loadProbeCandidates = Effect.fn("VcsCommitService.loadProbeCandidates")(function* (
				orgId: OrgId,
			) {
				const allInstallations = yield* asPersistence(repo.listInstallationsByOrg(orgId))
				const installations = Arr.filter(allInstallations, (installation) =>
					isInstallationProcessable(installation),
				)
				if (installations.length === 0) return Option.none<ReadonlyArray<ProbeCandidate>>()
				const perInstallation = yield* Effect.forEach(installations, (installation) =>
					Effect.gen(function* () {
						const provider = yield* registry
							.resolve(installation.provider)
							.pipe(
								Effect.mapError((e) => new IntegrationsUpstreamError({ message: e.message })),
							)
						const repos = yield* asPersistence(
							repo.listRepositoriesByInstallation(installation.id, "active"),
						)
						return Arr.map(
							Arr.filter(repos, (repository) => !repository.isArchived),
							(repository): ProbeCandidate => ({ installation, provider, repository }),
						)
					}),
				)
				const now = yield* Clock.currentTimeMillis
				const activity = yield* asPersistence(
					repo.latestCommitAtByRepository(orgId, Num.subtract(now, PROBE_ACTIVITY_WINDOW_MS)),
				)
				const latestById = new Map(Arr.map(activity, (row) => [row.repositoryId, row.latestAt ?? 0]))
				const byActivity = Order.mapInput(
					Order.flip(Order.Number),
					(candidate: ProbeCandidate) => latestById.get(candidate.repository.id) ?? 0,
				)
				return Option.some(Arr.sort(Arr.flatten(perInstallation), byActivity))
			})

			// Asks up to PROBE_REPO_CAP repos, PROBE_CONCURRENCY at a time, within PROBE_DEADLINE.
			// The first hit completes `hit`, which interrupts the walk: no new call starts after it.
			const probeCandidates = Effect.fn("VcsCommitService.probeCandidates")(function* (
				sha: GitCommitSha,
				all: ReadonlyArray<ProbeCandidate>,
			) {
				const candidates = Arr.take(all, PROBE_REPO_CAP)
				const hit = yield* Deferred.make<CommitProbeHit>()
				const probedRef = yield* Ref.make(0)
				const failedRef = yield* Ref.make(0)

				const probeOne = (candidate: ProbeCandidate) =>
					Effect.gen(function* () {
						if (yield* Deferred.isDone(hit)) return
						yield* Ref.update(probedRef, (count) => Num.increment(count))
						const outcome = yield* Effect.result(
							candidate.provider.fetchCommit(
								candidate.installation,
								{
									externalRepoId: candidate.repository.externalRepoId,
									owner: candidate.repository.owner,
									name: candidate.repository.name,
								},
								sha,
							),
						)
						// Best-effort: a repo that errors is skipped; another may have the commit.
						if (Result.isFailure(outcome))
							return yield* Ref.update(failedRef, (count) => Num.increment(count))
						if (Option.isSome(outcome.success)) {
							yield* Deferred.succeed(hit, {
								normalized: outcome.success.value,
								repository: candidate.repository,
							})
						}
					})

				const finished = yield* Effect.raceFirst(
					Effect.forEach(candidates, probeOne, { concurrency: PROBE_CONCURRENCY, discard: true }),
					Effect.asVoid(Deferred.await(hit)),
				).pipe(Effect.timeoutOption(PROBE_DEADLINE))

				const reposProbed = yield* Ref.get(probedRef)
				const failed = yield* Ref.get(failedRef)
				const missing = (
					outcome: "not_found" | "probe_budget" | "probe_errors",
					ttlSeconds: number,
				): ProbeResult => ({ _tag: "missing", outcome, reposProbed, ttlSeconds })

				const result: ProbeResult = (yield* Deferred.isDone(hit))
					? { _tag: "resolved", hit: yield* Deferred.await(hit), reposProbed }
					: Option.isNone(finished)
						? missing("probe_budget", PROBE_INCONCLUSIVE_TTL_S)
						: failed > 0
							? missing("probe_errors", PROBE_INCONCLUSIVE_TTL_S)
							: // Past the cap a retry asks the same repos again, so that miss keeps the full TTL.
								missing(
									all.length > candidates.length ? "probe_budget" : "not_found",
									PROBE_ANSWER_TTL_S,
								)

				yield* Effect.annotateCurrentSpan({
					"maple.vcs.repos_probed": reposProbed,
					"maple.vcs.probe_candidates": all.length,
					"maple.vcs.probe_failures": failed,
					"maple.vcs.probe_outcome": result._tag === "resolved" ? "resolved" : result.outcome,
					"maple.vcs.probe_budget": Option.isNone(finished)
						? "deadline"
						: all.length > candidates.length
							? "repo_cap"
							: "none",
				})
				return result
			})

			const resolveCommitDetail = Effect.fn("VcsCommitService.resolveCommitDetail")(function* (
				orgId: OrgId,
				rawSha: string,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })

				// Unguarded telemetry SHA: a non-40-hex value is a typed, non-retryable
				// error the dashboard renders as a muted "non-standard reference".
				const sha = yield* decodeSha(rawSha).pipe(
					Effect.mapError(
						() =>
							new VcsCommitShaInvalidError({
								message:
									"Commit reference is not a 40-character hex SHA — it may be a short SHA or a non-standard deployment identifier.",
								sha: rawSha,
							}),
					),
					Effect.tapError(() =>
						Effect.annotateCurrentSpan({
							"vcs.commit.outcome": "rejected",
							"vcs.commit.reason": "invalid_sha",
						}),
					),
				)
				yield* Effect.annotateCurrentSpan({ "vcs.commit.sha": sha })

				// Stored commits come first, so a commit stored after a cached miss always wins.
				const storedOpt = yield* asPersistence(repo.findCommitBySha(orgId, sha))
				if (Option.isSome(storedOpt)) {
					const stored = storedOpt.value
					const repoOpt = yield* asPersistence(repo.getRepositoryById(orgId, stored.repositoryId))
					const repoFullName = Option.match(repoOpt, {
						onNone: () => "",
						onSome: (r) => r.fullName,
					})
					yield* Effect.annotateCurrentSpan({
						"vcs.commit.outcome": "resolved",
						"vcs.commit.reason": "stored_hit",
						"vcs.commit.source": "stored",
						"vcs.repository.id": stored.repositoryId,
					})
					return detailFromCommit(stored, repoFullName)
				}

				const cached = yield* readCachedAnswer(orgId, sha)
				if (Option.isSome(cached)) {
					const entry = cached.value
					if (entry._tag === "missing") {
						yield* Effect.annotateCurrentSpan({
							"vcs.commit.outcome": "not_found",
							"vcs.commit.reason": "negative_cache_hit",
							"vcs.commit.source": "cache",
						})
						return yield* notFound(sha)
					}
					yield* Effect.annotateCurrentSpan({
						"vcs.commit.outcome": "resolved",
						"vcs.commit.reason": "cached_probe_hit",
						"vcs.commit.source": "cache",
						"vcs.repository.id": entry.repositoryId,
					})
					return detailFromInput(
						entry.commit,
						{ provider: entry.provider, fullName: entry.repoFullName },
						sha,
					)
				}

				// Resolve on the fly. Only processable (active) installations count.
				const candidates = yield* loadProbeCandidates(orgId)
				if (Option.isNone(candidates)) {
					yield* Effect.annotateCurrentSpan({
						"vcs.commit.outcome": "rejected",
						"vcs.commit.reason": "not_connected",
					})
					return yield* new IntegrationsNotConnectedError({
						message: "No VCS provider is connected for this organization.",
					})
				}

				const probe = yield* probeCandidates(sha, candidates.value)
				yield* Effect.annotateCurrentSpan({
					"vcs.commit.source": "probe",
					"vcs.commit.repos_probed": probe.reposProbed,
				})
				yield* writeProbeCache(orgId, sha, probe)

				if (probe._tag === "resolved") {
					const { normalized, repository } = probe.hit
					const persisted = yield* persistBestEffort(orgId, sha, repository, normalized)
					yield* Effect.annotateCurrentSpan({
						"vcs.commit.outcome": "resolved",
						"vcs.commit.reason": persisted ? "resolved_via_probe" : "persist_failed",
						"vcs.repository.id": repository.id,
					})
					return detailFromInput(normalized, repository, sha)
				}

				yield* Effect.annotateCurrentSpan({
					"vcs.commit.outcome": "not_found",
					"vcs.commit.reason": probe.outcome,
				})
				return yield* notFound(sha)
			})

			const resolveCommitDetails = Effect.fn("VcsCommitService.resolveCommitDetails")(function* (
				orgId: OrgId,
				rawShas: ReadonlyArray<string>,
				opts?: { readonly probe?: "inline" | "deferred" },
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "vcs.commit.requested": rawShas.length })

				// Non-40-hex references (short SHAs, non-standard deploy ids) are
				// dropped silently here. The singular endpoint still reports them as
				// VcsCommitShaInvalidError; in a list they're just rows that render
				// their raw reference, which is what the table does anyway.
				const decodedShas = yield* Effect.forEach(Arr.dedupe(rawShas), (raw) =>
					decodeSha(raw).pipe(Effect.option),
				)
				const shas = Arr.getSomes(decodedShas)
				if (shas.length === 0) return [] as ReadonlyArray<VcsCommitDetail>

				// 1. One read for every stored commit, then one read for the repos they
				//    belong to — two outbound calls for the whole batch.
				const stored = yield* asPersistence(repo.findCommitsByShas(orgId, shas))
				const repositories = yield* asPersistence(
					repo.getRepositoriesByIds(
						orgId,
						Arr.map(stored, (commit) => commit.repositoryId),
					),
				)
				const repoNameById = new Map(Arr.map(repositories, (r) => [r.id, r.fullName]))
				const details = Arr.map(stored, (commit) =>
					detailFromCommit(commit, repoNameById.get(commit.repositoryId) ?? ""),
				)

				// 2. Misses an earlier probe already answered, from the shared cache.
				const storedShas = new Set(Arr.map(stored, (commit) => commit.sha))
				const missing = Arr.filter(shas, (sha) => !storedShas.has(sha))
				const cachedEntries = yield* Effect.forEach(
					missing,
					(sha) => Effect.map(readCachedAnswer(orgId, sha), (entry) => [sha, entry] as const),
					{ concurrency: BULK_PROBE_CONCURRENCY },
				)
				const cachedHits = Arr.filterMap(cachedEntries, ([sha, entry]) =>
					Option.isSome(entry) && entry.value._tag === "found"
						? Result.succeed(
								detailFromInput(
									entry.value.commit,
									{ provider: entry.value.provider, fullName: entry.value.repoFullName },
									sha,
								),
							)
						: Result.failVoid,
				)
				const unanswered = Arr.filterMap(cachedEntries, ([sha, entry]) =>
					Option.isNone(entry) ? Result.succeed(sha) : Result.failVoid,
				)
				const toProbe = Arr.take(unanswered, BULK_PROBE_LIMIT)
				yield* Effect.annotateCurrentSpan({
					"vcs.commit.stored_hits": stored.length,
					"vcs.commit.cached": Num.subtract(cachedEntries.length, unanswered.length),
					"vcs.commit.probed": toProbe.length,
				})
				const answered = [...details, ...cachedHits]
				if (toProbe.length === 0) return answered

				// 3. Probe the rest. A deferring caller with a response to wait behind (the
				//    dashboard route) probes after it into the shared cache; others need the answer now.
				const defer = yield* AfterResponse
				if (opts?.probe !== "deferred" || defer === undefined) {
					const probed = yield* Effect.forEach(
						toProbe,
						// A miss is the normal case for an unconnected repo: never fail the batch.
						(sha) => resolveCommitDetail(orgId, sha).pipe(Effect.option),
						{ concurrency: BULK_PROBE_CONCURRENCY },
					)
					return [...answered, ...Arr.getSomes(probed)]
				}
				// Repo listing reads Postgres, so it runs now; deferred work may not touch the database.
				const candidates = yield* loadProbeCandidates(orgId).pipe(
					Effect.orElseSucceed(() => Option.none<ReadonlyArray<ProbeCandidate>>()),
				)
				if (Option.isSome(candidates)) {
					yield* runAfterResponse(
						Effect.forEach(
							toProbe,
							(sha) =>
								probeCandidates(sha, candidates.value).pipe(
									Effect.flatMap((result) => writeProbeCache(orgId, sha, result)),
								),
							{ concurrency: BULK_PROBE_CONCURRENCY, discard: true },
						).pipe(Effect.withSpan("VcsCommitService.probeAfterResponse")),
					)
				}
				return answered
			})

			const resolveCommitRanges = Effect.fn("VcsCommitService.resolveCommitRanges")(function* (
				orgId: OrgId,
				ranges: ReadonlyArray<{ readonly base: string; readonly head: string }>,
				opts: { readonly limit: number },
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "vcs.commit_range.requested": ranges.length })
				const decodedShas = yield* Effect.forEach(
					Arr.dedupe(Arr.flatMap(ranges, (range) => [range.base, range.head])),
					(raw) => decodeSha(raw).pipe(Effect.option),
				)
				const shas = Arr.getSomes(decodedShas)
				const stored = yield* asPersistence(repo.findCommitsByShas(orgId, shas))
				const bySha = new Map(Arr.map(stored, (commit) => [commit.sha as string, commit]))

				const unavailable = (range: { readonly base: string; readonly head: string }) =>
					({
						base: range.base,
						head: range.head,
						status: "unavailable",
						repoFullName: "",
						totalCount: 0,
						commits: [],
						truncated: false,
					}) satisfies VcsCommitRangeDetail

				// Only ranges whose ends share a repo and run forwards can be answered.
				const answerable = Arr.flatMap(ranges, (range) => {
					const base = bySha.get(range.base)
					const head = bySha.get(range.head)
					if (base === undefined || head === undefined) return []
					if (base.repositoryId !== head.repositoryId || base.committedAt > head.committedAt)
						return []
					return [{ range, base, head }]
				})
				const repoIds = Arr.dedupe(Arr.map(answerable, (entry) => entry.head.repositoryId))
				const repositories = yield* asPersistence(repo.getRepositoriesByIds(orgId, repoIds))
				const repoNameById = new Map(Arr.map(repositories, (r) => [r.id as string, r.fullName]))

				// One read per repo spanning every range in it, sliced in memory.
				const windows = yield* Effect.forEach(
					repoIds,
					(repositoryId) => {
						const inRepo = Arr.filter(
							answerable,
							(entry) => entry.head.repositoryId === repositoryId,
						)
						const afterMs = Num.ReducerMin.combineAll(
							Arr.map(inRepo, (entry) => entry.base.committedAt),
						)
						const untilMs = Num.ReducerMax.combineAll(
							Arr.map(inRepo, (entry) => entry.head.committedAt),
						)
						return asPersistence(
							repo.listCommitsInWindow(orgId, repositoryId, {
								afterMs,
								untilMs,
								limit: RANGE_WINDOW_LIMIT,
							}),
						).pipe(Effect.map((commits) => [repositoryId as string, commits] as const))
					},
					{ concurrency: 4 },
				)
				const commitsByRepo = new Map(windows)

				return Arr.map(ranges, (range): VcsCommitRangeDetail => {
					const found = Arr.findFirst(answerable, (candidate) => candidate.range === range)
					if (Option.isNone(found)) return unavailable(range)
					const entry = found.value
					const window = commitsByRepo.get(entry.head.repositoryId) ?? []
					const inRange = Arr.filter(
						window,
						(commit) =>
							commit.committedAt > entry.base.committedAt &&
							commit.committedAt <= entry.head.committedAt &&
							commit.sha !== entry.base.sha,
					)
					const oldest = window.at(-1)
					const truncated =
						window.length >= RANGE_WINDOW_LIMIT &&
						oldest !== undefined &&
						oldest.committedAt > entry.base.committedAt
					const repoFullName = repoNameById.get(entry.head.repositoryId) ?? ""
					return {
						base: range.base,
						head: range.head,
						status: "resolved",
						repoFullName,
						totalCount: inRange.length,
						commits: Arr.map(inRange.slice(0, opts.limit), (commit) =>
							detailFromCommit(commit, repoFullName),
						),
						truncated,
					}
				})
			})

			return {
				resolveCommitDetail,
				resolveCommitDetails,
				resolveCommitRanges,
			} satisfies VcsCommitServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(VcsProviderRegistry.layer, VcsRepository.layer)),
	)
}
