// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Secrets and Infrastructure as code pages' reads: the connected repositories and one kind's findings. */
import { RepoScanFindingsResponse, RepoScanRepositoriesResponse } from "@maple/domain/http"
import { RepoScanFindingKind } from "@maple/domain/repo-scan"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"

/** The repositories and their latest scans: a scan poll or Try again reads them again. */
export const RepoScanRepositoriesTag = Query.Tag("repoScanRepositories")
/** One kind's findings: a triage write, a finished scan or Try again reads them again. */
export const RepoScanFindingsTag = Query.Tag("repoScanFindings")

type OrgArgs = { readonly orgId: string }

/** The connected repositories, under the key the Foldkit page built. */
const repoScanRepositoriesRead = () =>
	Effect.flatMap(MapleInternalApiClient, (api) => api.repoScan.listRepositories()).pipe(
		Effect.mapError(toLoadFailure),
	)

/** Every finding of one kind; the page filters them on the client. */
export const repoScanFindingsRead = ({ kind }: OrgArgs & { readonly kind: RepoScanFindingKind }) =>
	Effect.flatMap(MapleInternalApiClient, (api) => api.repoScan.listFindings({ query: { kind } })).pipe(
		Effect.mapError(toLoadFailure),
	)

export class ListRepoScanRepositories extends Query.Service<ListRepoScanRepositories>()(
	"maple/RepoScanRepositories",
	{
		args: { orgId: Schema.String },
		success: RepoScanRepositoriesResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [RepoScanRepositoriesTag],
	},
) {
	static readonly layer = this.toLayer(repoScanRepositoriesRead)
}

export class ListRepoScanFindings extends Query.Service<ListRepoScanFindings>()("maple/RepoScanFindings", {
	args: { orgId: Schema.String, kind: RepoScanFindingKind },
	success: RepoScanFindingsResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RepoScanFindingsTag],
}) {
	static readonly layer = this.toLayer(repoScanFindingsRead)
}

/** The clock the last-scan times read at, read again every minute so they move. */
export class ReadRepoScanClock extends Query.Service<ReadRepoScanClock>()("maple/ReadRepoScanClock", {
	args: { orgId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
	refetchInterval: "1 minute",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
