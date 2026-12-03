// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** All findings' reads: the list a page at a time, the members who can own one, the due-date policy and Linear. */
import {
	SecurityFindingLinearResponse,
	SecurityFindingOwnersResponse,
	SecurityFindingPolicy,
	SecurityFindingsListResponse,
} from "@maple/domain/http"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { SecurityAllFindingsSearch } from "../../route/search"
import { listRequestOf, rowKeyOf } from "../pages/security/findings/derive"

export const FINDINGS_PAGE_LIMIT = 50

/** The list: a tracking write, a saved policy, a filed or unlinked issue, or Try again reads it again. */
export const SecurityFindingsListTag = Query.Tag("securityFindingsList")
/** The due-date policy: a save reads it again. */
export const SecurityFindingPolicyTag = Query.Tag("securityFindingPolicy")
/** The members, the policy and Linear: Try again reads them again. */
export const SecurityFindingsSideTag = Query.Tag("securityFindingsSide")

/** The findings under the URL's filters, a page at a time; a finding seen again between pages shows once. */
export class ListSecurityFindings extends Query.InfiniteService<ListSecurityFindings>()(
	"maple/ListSecurityFindings",
	{
		args: { orgId: Schema.String, search: SecurityAllFindingsSearch },
		page: SecurityFindingsListResponse,
		items: (page: SecurityFindingsListResponse) => page.findings,
		key: rowKeyOf,
		cursor: Schema.Finite,
		next: (last: SecurityFindingsListResponse) => Option.fromNullishOr(last.nextOffset),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SecurityFindingsListTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(MapleInternalApiClient, (api) => ({ search }, offset) => {
			const first = { ...listRequestOf(search), limit: FINDINGS_PAGE_LIMIT }
			const payload = Option.match(offset, {
				onNone: () => first,
				onSome: (from) => ({ ...first, offset: from }),
			})
			return api.securityFindings.list({ payload }).pipe(Effect.mapError(toLoadFailure))
		}),
	)
}

/** Members who can own findings. */
export class ListFindingOwners extends Query.Service<ListFindingOwners>()("maple/SecurityFindingOwners", {
	args: { orgId: Schema.String },
	success: SecurityFindingOwnersResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SecurityFindingsSideTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) => () => api.securityFindings.owners().pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** The org's due-date policy. */
export class GetFindingPolicy extends Query.Service<GetFindingPolicy>()("maple/SecurityFindingPolicy", {
	args: { orgId: Schema.String },
	success: SecurityFindingPolicy,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SecurityFindingPolicyTag, SecurityFindingsSideTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) => () => api.securityFindings.policy().pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** Linear for findings: connected or not, its teams and the team used last. */
export class GetFindingLinear extends Query.Service<GetFindingLinear>()("maple/SecurityFindingLinear", {
	args: { orgId: Schema.String },
	success: SecurityFindingLinearResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SecurityFindingsSideTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(api) => () => api.securityFindings.linear().pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/** The clock "first seen" and due dates read at, read again every minute so they move. */
export class ReadFindingsClock extends Query.Service<ReadFindingsClock>()("maple/ReadSecurityFindingsClock", {
	args: { orgId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
	refetchInterval: "1 minute",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
