// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Dependencies page's reads and writes: the repositories' scans, every finding, a scan, a triage. */
import { DependencyFindingId, DependencyFindingTriageStatus } from "@maple/domain/dependency-scan"
import {
	DependencyFindingsResponse,
	DependencyFindingView,
	DependencyScanRepositoriesResponse,
	VcsRepositoryId,
} from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { cachedRead } from "./define"

/** Every read of the page; Try again invalidates them together. */
export const DependenciesTag = Query.Tag("securityDependencies")
/** The repositories' scans, read again while a scan someone asked for is pending. */
export const DependencyRepositoriesTag = Query.Tag("securityDependencyRepositories")
/** Every finding, read again after a scan finishes or a triage is saved. */
export const DependencyFindingsTag = Query.Tag("securityDependencyFindings")

type Args = { readonly orgId: string }

/** The connected repositories and their latest scans, under the key the Foldkit page built. */
export const dependencyRepositoriesRead = cachedRead({
	operation: "dependencyScan.listRepositories",
	idleTtlMs: 30_000,
	schema: DependencyScanRepositoriesResponse,
	orgId: ({ orgId }: Args) => orgId,
	input: () => ({}),
	load: () =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.dependencyScan.listRepositories()).pipe(
			Effect.mapError(toLoadFailure),
		),
})

/** Every finding the scans left, under the key the Foldkit page built. */
export const dependencyFindingsRead = cachedRead({
	operation: "dependencyScan.listFindings",
	idleTtlMs: 30_000,
	schema: DependencyFindingsResponse,
	orgId: ({ orgId }: Args) => orgId,
	input: () => ({}),
	load: () =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.dependencyScan.listFindings({ query: {} })).pipe(
			Effect.mapError(toLoadFailure),
		),
})

export class ListDependencyRepositories extends Query.Service<ListDependencyRepositories>()(
	"maple/ListSecurityDependencyRepositories",
	{
		args: { orgId: Schema.String },
		success: DependencyScanRepositoriesResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [DependenciesTag, DependencyRepositoriesTag],
	},
) {
	static readonly layer = this.toLayer(dependencyRepositoriesRead.fetcher)
}

export class ListDependencyFindings extends Query.Service<ListDependencyFindings>()(
	"maple/ListSecurityDependencyFindings",
	{
		args: { orgId: Schema.String },
		success: DependencyFindingsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [DependenciesTag, DependencyFindingsTag],
	},
) {
	static readonly layer = this.toLayer(dependencyFindingsRead.fetcher)
}

/** The clock "last scan" reads at, read again every minute so it moves. */
export class ReadDependenciesClock extends Query.Service<ReadDependenciesClock>()(
	"maple/ReadSecurityDependenciesClock",
	{
		args: { orgId: Schema.String },
		success: Schema.Number,
		staleTime: "Infinity",
		refetchInterval: "1 minute",
		tags: [DependenciesTag],
	},
) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

/** Scan now: queues a scan of one repository's lockfiles. */
export class ScanRepository extends Command.Service<ScanRepository>()("securityDependencies/Scan", {
	args: { repositoryId: VcsRepositoryId },
	success: Schema.Struct({ queued: Schema.Boolean }),
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ repositoryId }) =>
					api.dependencyScan
						.scanRepository({ params: { repositoryId } })
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** A finding reopened, dismissed or accepted as a risk; the findings are read again after. */
export class TriageDependencyFinding extends Command.Service<TriageDependencyFinding>()(
	"securityDependencies/Triage",
	{
		args: {
			findingId: DependencyFindingId,
			status: DependencyFindingTriageStatus,
			reason: Schema.String,
		},
		success: DependencyFindingView,
		error: LoadFailure,
		invalidates: () => [DependencyFindingsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ findingId, status, reason }) =>
					api.dependencyScan
						.updateFinding({
							params: { findingId },
							payload: reason === "" ? { status } : { status, reason },
						})
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Try again: every read, again. */
export class RetryDependencies extends Command.Service<RetryDependencies>()("securityDependencies/Retry", {
	invalidates: () => [DependenciesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A poll tick while a scan is pending: the repositories, again. */
export class PollDependencyRepositories extends Command.Service<PollDependencyRepositories>()(
	"securityDependencies/PollRepositories",
	{ invalidates: () => [DependencyRepositoriesTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A finished scan changed the findings: they are read again. */
export class RefreshDependencyFindings extends Command.Service<RefreshDependencyFindings>()(
	"securityDependencies/RefreshFindings",
	{ invalidates: () => [DependencyFindingsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
