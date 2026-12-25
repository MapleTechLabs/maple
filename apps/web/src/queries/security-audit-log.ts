/** The Security audit log's reads: every platform's events a page at a time, and which platforms feed it. */
import { AuditTrailListResponse, AuditTrailSourcesResponse } from "@maple/domain/http"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"
import { SecurityAuditLogSearch } from "../route/search"

export const AUDIT_TRAIL_PAGE_LIMIT = 50

/** Every read of the page; Try again invalidates them together. */
export const AuditTrailTag = Query.Tag("securityAuditTrail")
/** The sources alone: their Try again leaves the event pages already loaded. */
export const AuditSourcesTag = Query.Tag("securityAuditSources")

const listEvents = (search: SecurityAuditLogSearch, cursor: string | undefined) =>
	Effect.flatMap(MapleInternalApiClient, (api) =>
		api.auditTrail.list({
			query: {
				...Option.match(Option.fromUndefinedOr(search.provider), {
					onNone: () => undefined,
					onSome: (provider) => ({ provider }),
				}),
				...Option.match(Option.fromUndefinedOr(search.category), {
					onNone: () => undefined,
					onSome: (category) => ({ category }),
				}),
				...Option.match(Option.fromUndefinedOr(search.outcome), {
					onNone: () => undefined,
					onSome: (outcome) => ({ outcome }),
				}),
				...Option.match(Option.fromUndefinedOr(search.actor), {
					onNone: () => undefined,
					onSome: (actor) => ({ actor }),
				}),
				...Option.match(Option.fromUndefinedOr(cursor), {
					onNone: () => undefined,
					onSome: (cursor) => ({ cursor }),
				}),
				limit: AUDIT_TRAIL_PAGE_LIMIT,
			},
		}),
	).pipe(Effect.mapError(toLoadFailure))

/** The events newest first, for the URL's filters, a page at a time (Load more). */
export class ListAuditTrail extends Query.InfiniteService<ListAuditTrail>()("maple/ListSecurityAuditTrail", {
	args: { orgId: Schema.String, search: SecurityAuditLogSearch },
	page: AuditTrailListResponse,
	items: (page: AuditTrailListResponse) => page.events,
	key: (event) => event.id,
	cursor: Schema.String,
	next: (last: AuditTrailListResponse) => Option.fromNullishOr(last.nextCursor),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AuditTrailTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ search }, cursor) =>
					listEvents(search, Option.getOrUndefined(cursor)).pipe(
						Effect.provideService(MapleInternalApiClient, client),
					),
		),
	)
}

/** Which platforms feed the log, as the query reads it. */
const auditSourcesRead = () =>
	Effect.flatMap(MapleInternalApiClient, (api) => api.auditTrail.sources()).pipe(
		Effect.mapError(toLoadFailure),
	)

export class ListAuditSources extends Query.Service<ListAuditSources>()("maple/ListSecurityAuditSources", {
	args: { orgId: Schema.String },
	success: AuditTrailSourcesResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AuditTrailTag, AuditSourcesTag],
}) {
	static readonly layer = this.toLayer(auditSourcesRead)
}

/** The clock the rows' relative times read at, read again every minute so they move. */
export class ReadAuditTrailClock extends Query.Service<ReadAuditTrailClock>()(
	"maple/ReadSecurityAuditTrailClock",
	{
		args: { orgId: Schema.String },
		success: Schema.Number,
		staleTime: "Infinity",
		refetchInterval: "1 minute",
		tags: [AuditTrailTag],
	},
) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
