import {
	GitCommitSha,
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsUpstreamError,
	isInstallationProcessable,
	type OrgId,
	type PullRequestContext,
	type PullRequestFile,
	type PullRequestReviewPublication,
	type PullRequestReviewPublished,
	type PullRequestSummary,
	type VcsInstallation,
	type VcsRepo,
	type VcsRepositoryRef,
	VcsSourceFileNotFoundError,
	VcsSourceRefNotFoundError,
	VcsSourceRepositoryNotFoundError,
} from "@maple/domain/http"
import {
	Cache,
	Context,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Result,
	Schema,
	String as Str,
	Array as Arr,
} from "effect"
import { VcsProviderRegistry } from "./VcsProviderRegistry"
import { VcsRepository } from "./VcsRepository"
import type { VcsCodeSearchMatch, VcsSourceFile } from "./VcsProviderClient"

export { VcsSourceFileNotFoundError, VcsSourceRefNotFoundError, VcsSourceRepositoryNotFoundError }

/**
 * Everything that can go wrong resolving *which* repository to talk to, before
 * a path is involved. Split out from `VcsSourceError` so the pull-request reads
 * do not advertise a file-not-found failure they cannot raise — a caller that
 * had to catch a dead tag to satisfy the compiler would be handling a case that
 * never happens.
 */
type VcsRepositoryScopedError =
	| IntegrationsNotConnectedError
	| IntegrationsPersistenceError
	| IntegrationsUpstreamError
	| VcsSourceRepositoryNotFoundError

type VcsSourceError = VcsRepositoryScopedError | VcsSourceFileNotFoundError

/** A commit the sandbox can check out: the exact SHA a ref names, and how to clone it. */
export interface RepositoryCheckout {
	readonly provider: VcsRepo["provider"]
	readonly fullName: string
	readonly ref: string
	readonly sha: GitCommitSha
	/** The remote to clone. Carries no credential of its own. */
	readonly remoteUrl: string
	/** Short-lived and scoped to this repository; staged into the sandbox, never put in a URL. */
	readonly token: string
}

const isCommitSha = Schema.is(GitCommitSha)

/**
 * A clone token lives an hour and is reused for half that, so a run of sandbox commands does not
 * mint one each. Repository access is still checked on every call; only the mint is shared.
 */
export const CLONE_CREDENTIALS_REUSE = Duration.minutes(30)

/** How long a SHA the provider confirmed is trusted without asking again. */
export const KNOWN_COMMIT_REUSE = Duration.hours(1)

/**
 * How long one org's connected repositories are reused. A repository disconnected inside the
 * window stays reachable until it ends; one connected inside it is found by a reload on miss.
 */
export const CONNECTED_REPOSITORIES_REUSE = Duration.seconds(30)

const CONNECTED_REPOS_CACHE_ATTRIBUTE = "maple.vcs.connected_repos_cache"

export interface ConnectedSourceRepository {
	readonly provider: VcsRepo["provider"]
	readonly fullName: string
	readonly defaultBranch: string
	readonly trackedBranch: string
	readonly htmlUrl: string
	readonly isPrivate: boolean
	readonly isArchived: boolean
	/** `error` when Maple's last sync of it failed: the App may have lost access to it. */
	readonly syncStatus: string
	readonly lastSyncError: string | null
}

export interface VcsSourceServiceApi {
	readonly listRepositories: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<ConnectedSourceRepository>, VcsRepositoryScopedError>
	/** Recent pull requests in one connected repository — the attach-a-PR picker's options. */
	readonly listPullRequests: (
		orgId: OrgId,
		repository: string,
		opts: { readonly limit: number },
	) => Effect.Effect<ReadonlyArray<PullRequestSummary>, VcsRepositoryScopedError>
	/**
	 * One pull request by number. `Option.none` covers both "no such PR" and — via
	 * the caller catching `VcsSourceRepositoryNotFoundError` — a repo this org has
	 * never connected, which is a routine case for a pasted link.
	 */
	readonly fetchPullRequest: (
		orgId: OrgId,
		repository: string,
		number: number,
	) => Effect.Effect<Option.Option<PullRequestSummary>, VcsRepositoryScopedError>
	/** Every file of one pull request's diff. The reviewer's view of what changed. */
	readonly listPullRequestFiles: (
		orgId: OrgId,
		repository: string,
		number: number,
	) => Effect.Effect<ReadonlyArray<PullRequestFile>, VcsRepositoryScopedError>
	/** Commits, existing discussion and head checks of one pull request. */
	readonly getPullRequestContext: (
		orgId: OrgId,
		repository: string,
		number: number,
	) => Effect.Effect<PullRequestContext, VcsRepositoryScopedError>
	/** Post a review's outcome onto its pull request. The only write this service makes. */
	readonly publishPullRequestReview: (
		orgId: OrgId,
		repository: string,
		publication: PullRequestReviewPublication,
	) => Effect.Effect<PullRequestReviewPublished, VcsRepositoryScopedError>
	readonly searchCode: (
		orgId: OrgId,
		repository: string,
		query: string,
		opts: { readonly path?: string; readonly limit: number },
	) => Effect.Effect<ReadonlyArray<VcsCodeSearchMatch>, VcsRepositoryScopedError>
	readonly readFile: (
		orgId: OrgId,
		repository: string,
		path: string,
		ref?: string,
	) => Effect.Effect<VcsSourceFile & { readonly ref: string }, VcsSourceError>
	/** The connected repository's size in bytes as its provider reports it, before any clone. */
	readonly repositorySizeBytes: (
		orgId: OrgId,
		repository: string,
	) => Effect.Effect<number, VcsRepositoryScopedError>
	/** Resolve `ref` (default: the tracked branch) to a commit and a pre-signed archive URL for it. */
	readonly resolveCheckout: (
		orgId: OrgId,
		repository: string,
		ref?: string,
	) => Effect.Effect<RepositoryCheckout, VcsRepositoryScopedError | VcsSourceRefNotFoundError>
}

const asPersistence = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>) =>
	effect.pipe(Effect.mapError((error) => new IntegrationsPersistenceError({ message: error.message })))

const toUpstream = (error: { readonly message: string; readonly status?: number }) =>
	new IntegrationsUpstreamError({
		message: error.message,
		...(!(error.status === undefined) ? { status: error.status } : undefined),
	})

const asUpstream = <A, E extends { readonly message: string; readonly status?: number }>(
	effect: Effect.Effect<A, E>,
) => effect.pipe(Effect.mapError(toUpstream))

/**
 * A clone credential refused because the installation cannot see the repository: GitHub answers
 * 422 naming the installation for a repository dropped from its selection, 404/410 once it is gone.
 * Other 422s (validation, abuse limits) stay upstream errors.
 */
const isRepositoryOutOfReach = (error: {
	readonly _tag: string
	readonly status?: number
	readonly message: string
}) =>
	error._tag === "@maple/http/errors/VcsRepoUnavailableError" ||
	error._tag === "@maple/http/errors/VcsInstallationGoneError" ||
	(error.status === 422 && Str.includes("not accessible to the parent installation")(error.message))

const repositoryOutOfReach = (repository: VcsRepositoryRef) =>
	new VcsSourceRepositoryNotFoundError({
		repository: `${repository.owner}/${repository.name}`,
		message: `The code host app installed for this organization can no longer read '${repository.owner}/${repository.name}'. Grant the installation access to it again, or pick another repository from list_source_repositories.`,
	})

export class VcsSourceService extends Context.Service<VcsSourceService, VcsSourceServiceApi>()(
	"@maple/backend/services/vcs/VcsSourceService",
	{
		make: Effect.gen(function* () {
			const repoStore = yield* VcsRepository
			const providers = yield* VcsProviderRegistry

			const activeInstallations = Effect.fn("VcsSourceService.activeInstallations")(function* (
				orgId: OrgId,
			) {
				const allInstallations = yield* asPersistence(repoStore.listInstallationsByOrg(orgId))
				const installations = Arr.filter(allInstallations, isInstallationProcessable)
				if (installations.length === 0) {
					return yield* new IntegrationsNotConnectedError({
						message: "No source repository integration is connected for this organization.",
					})
				}
				return installations
			})

			// Both reads at once: every source and sandbox call checks access, and in sequence they
			// were two round trips (one more per extra installation) in front of each call.
			const loadConnectedRepositories = Effect.fn("VcsSourceService.loadConnectedRepositories")(
				function* (orgId: OrgId) {
					const [installations, repositories] = yield* Effect.all(
						[
							activeInstallations(orgId),
							asPersistence(repoStore.listActiveRepositoriesByOrg(orgId)),
						],
						{ concurrency: 2 },
					)
					return Arr.flatMap(installations, (installation) =>
						Arr.filterMap(repositories, (repository) =>
							repository.installationId === installation.id
								? Result.succeed({ installation, repository })
								: Result.failVoid,
						),
					)
				},
			)

			// An agent turn asks for the same org's repositories dozens of times; one read serves a
			// short window. Failures (including "not connected") are never kept.
			const connectedRepositoriesByOrg = yield* Cache.makeWith(loadConnectedRepositories, {
				capacity: 64,
				timeToLive: (exit) => (Exit.isSuccess(exit) ? CONNECTED_REPOSITORIES_REUSE : Duration.zero),
			})

			const connectedRepositories = Effect.fn("VcsSourceService.connectedRepositories")(function* (
				orgId: OrgId,
			) {
				const hit = yield* Cache.has(connectedRepositoriesByOrg, orgId)
				yield* Effect.annotateCurrentSpan(CONNECTED_REPOS_CACHE_ATTRIBUTE, hit ? "hit" : "miss")
				return yield* Cache.get(connectedRepositoriesByOrg, orgId)
			})

			const reloadConnectedRepositories = Effect.fn("VcsSourceService.reloadConnectedRepositories")(
				function* (orgId: OrgId) {
					yield* Effect.annotateCurrentSpan(CONNECTED_REPOS_CACHE_ATTRIBUTE, "reload")
					yield* Cache.invalidate(connectedRepositoriesByOrg, orgId)
					return yield* Cache.get(connectedRepositoriesByOrg, orgId)
				},
			)

			const cloneCredentials = yield* Cache.makeWith(
				(key: {
					readonly provider: VcsRepo["provider"]
					readonly installation: VcsInstallation
					readonly repository: VcsRepositoryRef
				}) =>
					asUpstream(providers.resolve(key.provider)).pipe(
						Effect.flatMap((provider) =>
							provider
								.fetchCloneCredentials(key.installation, key.repository)
								.pipe(
									Effect.mapError((error) =>
										isRepositoryOutOfReach(error)
											? repositoryOutOfReach(key.repository)
											: toUpstream(error),
									),
								),
						),
					),
				{
					capacity: 256,
					timeToLive: (exit) => (Exit.isSuccess(exit) ? CLONE_CREDENTIALS_REUSE : Duration.zero),
				},
			)

			// A commit that exists stays existing, so a confirmed SHA is not asked again for a while.
			// Only found commits are kept: a SHA pushed a moment later must resolve on the next call.
			const knownCommits = yield* Cache.makeWith(
				(key: {
					readonly provider: VcsRepo["provider"]
					readonly installation: VcsInstallation
					readonly repository: VcsRepositoryRef
					readonly sha: string
				}) =>
					asUpstream(providers.resolve(key.provider)).pipe(
						Effect.flatMap((provider) =>
							asUpstream(provider.resolveRef(key.installation, key.repository, key.sha)),
						),
					),
				{
					capacity: 512,
					timeToLive: (exit) =>
						Exit.isSuccess(exit) && Option.isSome(exit.value)
							? KNOWN_COMMIT_REUSE
							: Duration.zero,
				},
			)

			const resolveRepository = Effect.fn("VcsSourceService.resolveRepository")(function* (
				orgId: OrgId,
				fullName: string,
			) {
				const wanted = Str.toLowerCase(fullName)
				const find = <T extends { readonly repository: { readonly fullName: string } }>(
					entries: ReadonlyArray<T>,
				) => Arr.findFirst(entries, (entry) => Str.toLowerCase(entry.repository.fullName) === wanted)
				// A miss may be a repository connected after the cached read: reload once, then fail.
				const cached = yield* connectedRepositories(orgId).pipe(Effect.map(find))
				const found = Option.getOrUndefined(
					Option.isSome(cached)
						? cached
						: yield* reloadConnectedRepositories(orgId).pipe(Effect.map(find)),
				)
				if (found === undefined) {
					return yield* new VcsSourceRepositoryNotFoundError({
						repository: fullName,
						message: `Repository '${fullName}' is not connected to this Maple organization. Call list_source_repositories to see the available repositories.`,
					})
				}
				return found
			})

			const listRepositories = Effect.fn("VcsSourceService.listRepositories")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const entries = yield* connectedRepositories(orgId)
				return Arr.map(entries, ({ repository }) => ({
					provider: repository.provider,
					fullName: repository.fullName,
					defaultBranch: repository.defaultBranch,
					trackedBranch: repository.trackedBranch ?? repository.defaultBranch,
					htmlUrl: repository.htmlUrl,
					isPrivate: repository.isPrivate,
					isArchived: repository.isArchived,
					syncStatus: repository.syncStatus,
					lastSyncError: repository.lastSyncError,
				})).sort((a, b) => Str.localeCompare(b.fullName)(a.fullName))
			})

			const listPullRequests: VcsSourceServiceApi["listPullRequests"] = Effect.fn(
				"VcsSourceService.listPullRequests",
			)(function* (orgId, repositoryName, opts) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": repositoryName,
				})
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				const pullRequests = yield* asUpstream(
					provider.fetchPullRequests(
						installation,
						{
							externalRepoId: repository.externalRepoId,
							owner: repository.owner,
							name: repository.name,
						},
						opts,
					),
				)
				yield* Effect.annotateCurrentSpan({ "result.rowCount": pullRequests.length })
				return pullRequests
			})

			const fetchPullRequest: VcsSourceServiceApi["fetchPullRequest"] = Effect.fn(
				"VcsSourceService.fetchPullRequest",
			)(function* (orgId, repositoryName, number) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": repositoryName,
					"vcs.pull_request.number": number,
				})
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				return yield* asUpstream(
					provider.fetchPullRequest(
						installation,
						{
							externalRepoId: repository.externalRepoId,
							owner: repository.owner,
							name: repository.name,
						},
						number,
					),
				)
			})

			const listPullRequestFiles: VcsSourceServiceApi["listPullRequestFiles"] = Effect.fn(
				"VcsSourceService.listPullRequestFiles",
			)(function* (orgId, repositoryName, number) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": repositoryName,
					"vcs.pull_request.number": number,
				})
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				const { files } = yield* asUpstream(
					provider.fetchPullRequestFiles(
						installation,
						{
							externalRepoId: repository.externalRepoId,
							owner: repository.owner,
							name: repository.name,
						},
						number,
					),
				)
				yield* Effect.annotateCurrentSpan({ "result.rowCount": files.length })
				return files
			})

			const getPullRequestContext: VcsSourceServiceApi["getPullRequestContext"] = Effect.fn(
				"VcsSourceService.getPullRequestContext",
			)(function* (orgId, repositoryName, number) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": repositoryName,
					"vcs.pull_request.number": number,
				})
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				return yield* asUpstream(
					provider.fetchPullRequestContext(
						installation,
						{
							externalRepoId: repository.externalRepoId,
							owner: repository.owner,
							name: repository.name,
						},
						number,
					),
				)
			})

			const publishPullRequestReview: VcsSourceServiceApi["publishPullRequestReview"] = Effect.fn(
				"VcsSourceService.publishPullRequestReview",
			)(function* (orgId, repositoryName, publication) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": repositoryName,
					"vcs.pull_request.number": publication.number,
					"vcs.ref.head.revision": publication.headSha,
				})
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				return yield* asUpstream(
					provider.publishPullRequestReview(
						installation,
						{
							externalRepoId: repository.externalRepoId,
							owner: repository.owner,
							name: repository.name,
						},
						publication,
					),
				)
			})

			const searchCode: VcsSourceServiceApi["searchCode"] = Effect.fn("VcsSourceService.searchCode")(
				function* (orgId, repositoryName, query, opts) {
					yield* Effect.annotateCurrentSpan({
						orgId,
						"vcs.repository.full_name": repositoryName,
						"vcs.source.query_length": query.length,
					})
					const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
					const provider = yield* asUpstream(providers.resolve(repository.provider))
					return yield* asUpstream(
						provider.searchCode(
							installation,
							{
								externalRepoId: repository.externalRepoId,
								owner: repository.owner,
								name: repository.name,
							},
							query,
							opts,
						),
					)
				},
			)

			const readFile: VcsSourceServiceApi["readFile"] = Effect.fn("VcsSourceService.readFile")(
				function* (orgId, repositoryName, path, requestedRef) {
					yield* Effect.annotateCurrentSpan({
						orgId,
						"vcs.repository.full_name": repositoryName,
						"vcs.source.path": path,
					})
					const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
					const ref = requestedRef ?? repository.trackedBranch ?? repository.defaultBranch
					const provider = yield* asUpstream(providers.resolve(repository.provider))
					const file = yield* asUpstream(
						provider.fetchSourceFile(
							installation,
							{
								externalRepoId: repository.externalRepoId,
								owner: repository.owner,
								name: repository.name,
							},
							path,
							ref,
						),
					)
					if (Option.isNone(file)) {
						return yield* new VcsSourceFileNotFoundError({
							repository: repository.fullName,
							path,
							ref,
							message: `No file '${path}' exists in '${repository.fullName}' at ref '${ref}'.`,
						})
					}
					return { ...file.value, ref }
				},
			)

			const resolveCheckout: VcsSourceServiceApi["resolveCheckout"] = Effect.fn(
				"VcsSourceService.resolveCheckout",
			)(function* (orgId, repositoryName, requestedRef) {
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				const ref = requestedRef ?? repository.trackedBranch ?? repository.defaultBranch
				yield* Effect.annotateCurrentSpan({
					orgId,
					"vcs.repository.full_name": repository.fullName,
					"vcs.ref.head.name": ref,
				})
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				const repoRef = {
					externalRepoId: repository.externalRepoId,
					owner: repository.owner,
					name: repository.name,
				}
				// A full SHA is still confirmed: agents invent plausible ones, and an unknown SHA
				// otherwise fails later inside the clone as `not our ref`.
				const resolved = isCommitSha(ref)
					? yield* Cache.get(knownCommits, {
							provider: repository.provider,
							installation,
							repository: repoRef,
							sha: ref,
						})
					: yield* asUpstream(provider.resolveRef(installation, repoRef, ref))
				if (Option.isNone(resolved)) {
					// The message is the agent's only chance to recover: sandbox tool failures are
					// returned to the model as the call's text, so a bare "no such ref" leaves it
					// with nothing to try next. An agent reading a `service.version` of `0.0.14` and
					// passing it here is the case that produced this, repeatedly, in prod.
					return yield* new VcsSourceRefNotFoundError({
						repository: repository.fullName,
						ref,
						message:
							`No ref '${ref}' exists in '${repository.fullName}'. ` +
							`Pass a commit SHA or branch that the telemetry actually carries ` +
							`(\`vcs.ref.head.revision\`), or omit the ref to use the repository's tracked branch. ` +
							`A service version string is not a git ref.`,
					})
				}
				const credentials = yield* Cache.get(cloneCredentials, {
					provider: repository.provider,
					installation,
					repository: repoRef,
				})
				yield* Effect.annotateCurrentSpan({ "vcs.ref.head.revision": resolved.value })
				return {
					provider: repository.provider,
					fullName: repository.fullName,
					ref,
					sha: resolved.value,
					...credentials,
				}
			})

			const repositorySizeBytes: VcsSourceServiceApi["repositorySizeBytes"] = Effect.fn(
				"VcsSourceService.repositorySizeBytes",
			)(function* (orgId, repositoryName) {
				const { installation, repository } = yield* resolveRepository(orgId, repositoryName)
				yield* Effect.annotateCurrentSpan({ orgId, "vcs.repository.full_name": repository.fullName })
				const provider = yield* asUpstream(providers.resolve(repository.provider))
				return yield* asUpstream(
					provider.repositorySizeBytes(installation, {
						externalRepoId: repository.externalRepoId,
						owner: repository.owner,
						name: repository.name,
					}),
				)
			})

			return {
				repositorySizeBytes,
				listRepositories,
				listPullRequests,
				fetchPullRequest,
				listPullRequestFiles,
				getPullRequestContext,
				publishPullRequestReview,
				searchCode,
				readFile,
				resolveCheckout,
			} satisfies VcsSourceServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(VcsProviderRegistry.layer, VcsRepository.layer)),
	)
}
