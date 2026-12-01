import type { RepoScanFindingRow, RepoScanRow } from "@maple/db/tables"
import {
	isInstallationProcessable,
	RepoScanConflictError,
	RepoScanFindingNotFoundError,
	type RepoScanFindingsQuery,
	type RepoScanFindingsResponse,
	type RepoScanFindingUpdateRequest,
	type RepoScanFindingView,
	RepoScanForbiddenError,
	RepoScanPersistenceError,
	type RepoScanRepositoriesResponse,
	RepoScanRepositoryNotFoundError,
	type RepoScanSummary,
	type VcsInstallation,
	type VcsRepo,
	type VcsRepositoryId,
} from "@maple/domain/http"
import {
	REPO_SCAN_ABANDONED_AFTER_MS,
	REPO_SCAN_MANUAL_COOLDOWN_MS,
	type RepoScanFindingId,
	type RepoScanFindingKind,
	type RepoScanFindingStatus,
} from "@maple/domain/repo-scan"
import type { OrgId, UserId } from "@maple/primitives"
import { Clock, Context, Effect, Layer, Option, Array as Arr } from "effect"
import { SandboxFetcher } from "@maple/backend/platform/bindings"
import { VcsRepository } from "@maple/backend/services/integrations/vcs/VcsRepository"
import { VcsSyncQueue } from "@maple/backend/services/integrations/vcs/VcsSyncQueue"
import { OrganizationFeatureFlagsService } from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { RepoScanStore } from "./RepoScanStore"

// The Secrets and Infrastructure as code tabs' reads and writes: repositories with their latest
// scan, findings with their repository named, triage, and "scan now" through the VCS sync queue.

/** Findings returned per read; the table sorts worst first, so the cut drops the least severe. */
export const REPO_SCAN_FINDINGS_LIMIT = 500

export interface ConnectedRepository {
	readonly installation: VcsInstallation
	readonly repository: VcsRepo
}

const persistence =
	(message: string) =>
	(error: { readonly _tag: string; readonly message: string }): RepoScanPersistenceError =>
		new RepoScanPersistenceError({ message: `${message}: ${error.message}`, cause: error._tag })

export const repoScanSummaryOf = (row: RepoScanRow): RepoScanSummary => ({
	id: row.id,
	commitSha: row.commitSha,
	ref: row.ref,
	trigger: row.trigger,
	status: row.status,
	secretMode: row.secretMode,
	secretStatus: row.secretStatus,
	secretCount: row.secretCount,
	misconfigurationCount: row.misconfigurationCount,
	error: row.error,
	startedAt: row.startedAt,
	finishedAt: row.finishedAt,
})

export const repoScanFindingViewOf = (
	row: RepoScanFindingRow,
	repository: { readonly fullName: string; readonly htmlUrl: string | null } | undefined,
): RepoScanFindingView => ({
	id: row.id,
	repositoryId: row.repositoryId,
	repositoryFullName: repository?.fullName ?? "unknown repository",
	repositoryHtmlUrl: repository?.htmlUrl ?? null,
	kind: row.kind,
	ruleId: row.ruleId,
	title: row.title,
	description: row.description,
	severity: row.severity,
	filePath: row.filePath,
	startLine: row.startLine,
	endLine: row.endLine,
	commitSha: row.commitSha,
	authoredAt: row.authoredAt,
	fingerprint: row.fingerprint,
	resolution: row.resolution,
	resourceType: row.resourceType,
	resource: row.resource,
	primaryUrl: row.primaryUrl,
	status: row.status,
	firstSeenScanId: row.firstSeenScanId,
	lastSeenScanId: row.lastSeenScanId,
	firstSeenSha: row.firstSeenSha,
	lastSeenSha: row.lastSeenSha,
	fixedScanId: row.fixedScanId,
	fixedSha: row.fixedSha,
	statusReason: row.statusReason,
	statusChangedBy: row.statusChangedBy,
	statusChangedAt: row.statusChangedAt,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

export interface RepoScanReaderApi {
	/** Whether this deployment has the repository sandbox the scans run in. */
	readonly scanAvailable: boolean
	/** The org's active repositories under a processable installation. */
	readonly connectedRepositories: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<ConnectedRepository>, RepoScanPersistenceError>
	/** Each connected repository with its latest scan and open finding counts. */
	readonly listRepositories: (
		orgId: OrgId,
	) => Effect.Effect<RepoScanRepositoriesResponse, RepoScanPersistenceError>
	/** Findings of connected repositories only, worst first. */
	readonly listFindings: (
		orgId: OrgId,
		query: {
			readonly kind?: RepoScanFindingKind | undefined
			readonly status?: RepoScanFindingStatus | undefined
			readonly repositoryId?: VcsRepositoryId | undefined
			readonly limit?: number | undefined
		},
	) => Effect.Effect<RepoScanFindingsResponse, RepoScanPersistenceError>
	/** One finding of a connected repository; None when it or its repository is gone. */
	readonly getFinding: (
		orgId: OrgId,
		id: RepoScanFindingId,
	) => Effect.Effect<Option.Option<RepoScanFindingView>, RepoScanPersistenceError>
}

/**
 * The tabs' reads without the queue or the rollout gate, for any caller that reads findings across
 * sources. The caller owns the `securityPosture` check.
 */
export class RepoScanReader extends Context.Service<RepoScanReader, RepoScanReaderApi>()(
	"@maple/backend/services/repo-scan/RepoScanReader",
	{
		make: Effect.gen(function* () {
			const store = yield* RepoScanStore
			const vcs = yield* VcsRepository
			// Without the sandbox binding no scan is queued or run (`live.ts`).
			const sandboxBinding = yield* SandboxFetcher
			const scanAvailable = Option.isSome(sandboxBinding)

			const connectedRepositories: RepoScanReaderApi["connectedRepositories"] = Effect.fn(
				"RepoScanReader.connectedRepositories",
			)(
				function* (orgId) {
					const allInstallations = yield* vcs.listInstallationsByOrg(orgId)
					const installations = Arr.filter(allInstallations, isInstallationProcessable)
					const repositories = yield* Effect.forEach(installations, (installation) =>
						vcs.listRepositoriesByInstallation(installation.id, "active").pipe(
							Effect.map((list) =>
								Arr.map(list, (repository): ConnectedRepository => ({
									installation,
									repository,
								})),
							),
						),
					)
					return repositories.flat()
				},
				Effect.mapError(persistence("Could not list repositories")),
			)

			const listRepositories: RepoScanReaderApi["listRepositories"] = Effect.fn(
				"RepoScanReader.listRepositories",
			)(function* (orgId) {
				const connected = yield* connectedRepositories(orgId)
				const [latest, counts] = yield* Effect.all(
					[store.latestScans({ orgId }), store.openCounts({ orgId })],
					{ concurrency: 2 },
				).pipe(Effect.mapError(persistence("Could not read the scans")))
				const latestByRepo = new Map(Arr.map(latest, (row) => [row.repositoryId, row]))
				const countOf = (repositoryId: VcsRepositoryId, kind: RepoScanFindingKind) =>
					Option.match(
						Arr.findFirst(
							counts,
							(count) => count.repositoryId === repositoryId && count.kind === kind,
						),
						{ onNone: () => 0, onSome: (count) => count.count },
					)
				return {
					scanAvailable,
					repositories: Arr.map(connected, ({ repository }) => {
						const scan = latestByRepo.get(repository.id)
						return {
							id: repository.id,
							fullName: repository.fullName,
							htmlUrl: repository.htmlUrl,
							trackedBranch: repository.trackedBranch ?? repository.defaultBranch,
							latestScan: scan === undefined ? null : repoScanSummaryOf(scan),
							openSecrets: countOf(repository.id, "secret"),
							openMisconfigurations: countOf(repository.id, "misconfiguration"),
						}
					}),
				}
			})

			const listFindings: RepoScanReaderApi["listFindings"] = Effect.fn("RepoScanReader.listFindings")(
				function* (orgId, query) {
					const connected = yield* connectedRepositories(orgId)
					const byId = new Map(Arr.map(connected, ({ repository }) => [repository.id, repository]))
					const rows = yield* store
						.listFindings({
							orgId,
							kind: query.kind,
							status: query.status,
							repositoryId: query.repositoryId,
							repositoryIds: [...byId.keys()],
							limit: query.limit ?? REPO_SCAN_FINDINGS_LIMIT,
						})
						.pipe(Effect.mapError(persistence("Could not read the findings")))
					return {
						findings: Arr.map(rows, (row) =>
							repoScanFindingViewOf(row, byId.get(row.repositoryId)),
						),
					}
				},
			)

			const getFinding: RepoScanReaderApi["getFinding"] = Effect.fn("RepoScanReader.getFinding")(
				function* (orgId, id) {
					const row = yield* store
						.getFinding({ orgId, id })
						.pipe(Effect.mapError(persistence("Could not read the finding")))
					if (Option.isNone(row)) return Option.none()
					const connected = yield* connectedRepositories(orgId)
					const owner = Arr.findFirst(
						connected,
						({ repository }) => repository.id === row.value.repositoryId,
					)
					return Option.map(owner, ({ repository }) => repoScanFindingViewOf(row.value, repository))
				},
			)

			return {
				scanAvailable,
				connectedRepositories,
				listRepositories,
				listFindings,
				getFinding,
			} satisfies RepoScanReaderApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(RepoScanStore.layer, VcsRepository.layer)),
	)
}

type Failure = RepoScanPersistenceError | RepoScanForbiddenError

export interface RepoScanServiceApi {
	readonly listRepositories: (orgId: OrgId) => Effect.Effect<RepoScanRepositoriesResponse, Failure>
	readonly requestScan: (
		orgId: OrgId,
		repositoryId: VcsRepositoryId,
	) => Effect.Effect<
		{ readonly queued: boolean },
		Failure | RepoScanRepositoryNotFoundError | RepoScanConflictError
	>
	readonly listFindings: (
		orgId: OrgId,
		query: RepoScanFindingsQuery,
	) => Effect.Effect<RepoScanFindingsResponse, Failure>
	readonly updateFinding: (
		orgId: OrgId,
		actor: UserId,
		findingId: RepoScanFindingId,
		request: RepoScanFindingUpdateRequest,
	) => Effect.Effect<
		{ readonly finding: RepoScanFindingView; readonly previousStatus: RepoScanFindingStatus },
		Failure | RepoScanFindingNotFoundError
	>
}

/** The tabs' endpoints: the reader behind the `securityPosture` rollout, plus triage and scan now. */
export class RepoScanService extends Context.Service<RepoScanService, RepoScanServiceApi>()(
	"@maple/backend/services/repo-scan/RepoScanService",
	{
		make: Effect.gen(function* () {
			const store = yield* RepoScanStore
			const vcs = yield* VcsRepository
			const queue = yield* VcsSyncQueue
			const featureFlags = yield* OrganizationFeatureFlagsService
			const reader = yield* RepoScanReader.make

			const enabled = Effect.fn("RepoScanService.enabled")(function* (orgId: OrgId) {
				const flags = yield* featureFlags.flags(orgId)
				if (!flags.securityPosture)
					return yield* new RepoScanForbiddenError({
						message: "Repository scans are not enabled for this organization.",
					})
			})

			const listRepositories: RepoScanServiceApi["listRepositories"] = (orgId) =>
				enabled(orgId).pipe(Effect.andThen(reader.listRepositories(orgId)))

			const listFindings: RepoScanServiceApi["listFindings"] = (orgId, query) =>
				enabled(orgId).pipe(Effect.andThen(reader.listFindings(orgId, query)))

			const requestScan: RepoScanServiceApi["requestScan"] = Effect.fn("RepoScanService.requestScan")(
				function* (orgId, repositoryId) {
					yield* enabled(orgId)
					// Queued without a sandbox, the job would be dropped and the button would lie.
					if (!reader.scanAvailable)
						return yield* new RepoScanConflictError({
							message: "Repository scans do not run on this deployment.",
							reason: "no_sandbox",
						})
					const notFound = new RepoScanRepositoryNotFoundError({
						message: "This repository is not connected to the organization",
						repositoryId,
					})
					const repository = yield* vcs
						.getRepositoryById(orgId, repositoryId)
						.pipe(Effect.mapError(persistence("Could not read the repository")))
					if (Option.isNone(repository) || repository.value.status !== "active")
						return yield* notFound
					const installation = yield* vcs
						.getInstallationById(orgId, repository.value.installationId)
						.pipe(Effect.mapError(persistence("Could not read the installation")))
					if (Option.isNone(installation) || !isInstallationProcessable(installation.value))
						return yield* notFound
					const latest = yield* store
						.latestScan({ orgId, repositoryId, anyStatus: true })
						.pipe(Effect.mapError(persistence("Could not read the last scan")))
					const now = yield* Clock.currentTimeMillis
					// One running past the abandoned cutoff died; the queued scan settles it.
					if (
						Option.exists(
							latest,
							(row) =>
								row.status === "running" &&
								now - row.startedAt < REPO_SCAN_ABANDONED_AFTER_MS,
						)
					)
						return yield* new RepoScanConflictError({
							message: "A scan of this repository is already running.",
							reason: "running",
						})
					if (
						Option.exists(
							latest,
							(row) =>
								row.status !== "running" &&
								now - row.startedAt < REPO_SCAN_MANUAL_COOLDOWN_MS,
						)
					)
						return yield* new RepoScanConflictError({
							message:
								"This repository was scanned moments ago. Try again in a couple of minutes.",
							reason: "cooldown",
						})
					yield* queue
						.send({
							kind: "repo-scan",
							provider: repository.value.provider,
							externalInstallationId: installation.value.externalInstallationId,
							externalRepoId: repository.value.externalRepoId,
							trigger: "manual",
						})
						.pipe(Effect.mapError(persistence("Could not queue the scan")))
					return { queued: true }
				},
			)

			const updateFinding: RepoScanServiceApi["updateFinding"] = Effect.fn(
				"RepoScanService.updateFinding",
			)(function* (orgId, actor, findingId, request) {
				yield* enabled(orgId)
				// A finding of a repository the org no longer has is not listed, so it cannot be triaged either.
				const notFound = new RepoScanFindingNotFoundError({ message: "No such finding", findingId })
				const existing = yield* reader.getFinding(orgId, findingId)
				if (Option.isNone(existing)) return yield* notFound
				const row = yield* store
					.setFindingStatus({
						orgId,
						id: findingId,
						status: request.status,
						reason: request.reason ?? null,
						actor,
					})
					.pipe(
						Effect.catchTags({
							"@maple/repo-scan/RepoScanFindingNotFoundError": () => Effect.fail(notFound),
							"@maple/repo-scan/RepoScanPersistenceError": (error) =>
								Effect.fail(persistence("Could not update the finding")(error)),
						}),
					)
				return {
					finding: repoScanFindingViewOf(row, {
						fullName: existing.value.repositoryFullName,
						htmlUrl: existing.value.repositoryHtmlUrl,
					}),
					previousStatus: existing.value.status,
				}
			})

			return { listRepositories, requestScan, listFindings, updateFinding } satisfies RepoScanServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(RepoScanStore.layer, VcsRepository.layer, VcsSyncQueue.layer)),
	)
}
