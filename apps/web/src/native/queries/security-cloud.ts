// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Security Cloud page's reads: the overview, the findings a page at a time, and one finding. */
import {
	CloudFindingDetailQuery,
	CloudFindingDetailResponse,
	CloudFindingsListResponse,
	CloudSecurityOverviewResponse,
} from "@maple/domain/http"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { SecurityCloudSearch } from "../../route/search"
import { listRequestOf } from "../pages/security/cloud/derive"
import { cachedRead } from "./define"

export const CLOUD_PAGE_LIMIT = 50

/** Every read of the page; Try again invalidates them together. */
export const CloudSecurityTag = Query.Tag("securityCloud")

/** Which clouds are connected and which services answer, under the key the Foldkit page built. */
export const cloudOverviewRead = cachedRead({
	operation: "cloudSecurity.overview",
	idleTtlMs: 30_000,
	schema: CloudSecurityOverviewResponse,
	orgId: ({ orgId }: { readonly orgId: string }) => orgId,
	input: () => ({}),
	load: () =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.cloudSecurity.overview()).pipe(
			Effect.mapError(toLoadFailure),
		),
})

export class CloudOverview extends Query.Service<CloudOverview>()("maple/SecurityCloudOverview", {
	args: { orgId: Schema.String },
	success: CloudSecurityOverviewResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [CloudSecurityTag],
}) {
	static readonly layer = this.toLayer(cloudOverviewRead.fetcher)
}

/** A finding's identity: the store's key past the org. */
const keyOf = (finding: CloudFindingsListResponse["findings"][number]) =>
	`${finding.connectionId}\n${finding.region}\n${finding.source}\n${finding.findingId}`

/** The findings under the URL's filters, a page at a time; a finding seen again between pages shows once. */
export class ListCloudFindings extends Query.InfiniteService<ListCloudFindings>()(
	"maple/ListSecurityCloudFindings",
	{
		args: { orgId: Schema.String, search: SecurityCloudSearch },
		page: CloudFindingsListResponse,
		items: (page: CloudFindingsListResponse) => page.findings,
		key: keyOf,
		cursor: Schema.Finite,
		next: (last: CloudFindingsListResponse) => Option.fromNullishOr(last.nextOffset),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [CloudSecurityTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ search }, offset) => {
					const first = { ...listRequestOf(search), limit: CLOUD_PAGE_LIMIT }
					const payload = Option.match(offset, {
						onNone: () => first,
						onSome: (from) => ({ ...first, offset: from }),
					})
					return api.cloudSecurity.listFindings({ payload }).pipe(Effect.mapError(toLoadFailure))
				},
		),
	)
}

export class GetCloudFinding extends Query.Service<GetCloudFinding>()("maple/GetSecurityCloudFinding", {
	args: { orgId: Schema.String, query: CloudFindingDetailQuery },
	success: CloudFindingDetailResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [CloudSecurityTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) =>
				({ query }) =>
					api.cloudSecurity.finding({ query }).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** The clock "last seen" reads at, read again every minute so it moves. */
export class ReadCloudClock extends Query.Service<ReadCloudClock>()("maple/ReadSecurityCloudClock", {
	args: { orgId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
	refetchInterval: "1 minute",
	tags: [CloudSecurityTag],
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
