import * as CH from "@maple/query-engine/ch"
import type { TimeBounds } from "../../lib/time"
import type { DateTime } from "effect"
import { Number as Num, Effect, Option, Array as Arr } from "effect"
import { localParams, queryRows } from "../../data/local-query"
import type { SessionFacets, SessionRow } from "./model"

// The sessions list queries as Effects.

export const PAGE_SIZE = 50

export interface SessionFilters {
	readonly service: string | undefined
	readonly browser: string | undefined
	readonly device: string | undefined
	readonly errorsOnly: boolean
	readonly search: string | undefined
}

/** The filters as session query options: an absent filter is a missing key. */
const queryFiltersOf = (filters: SessionFilters) => ({
	...Option.match(Option.fromUndefinedOr(filters.service), {
		onNone: () => undefined,
		onSome: (service) => ({ serviceName: service }),
	}),
	...Option.match(Option.fromUndefinedOr(filters.browser), {
		onNone: () => undefined,
		onSome: (browser) => ({ browser }),
	}),
	...Option.match(Option.fromUndefinedOr(filters.device), {
		onNone: () => undefined,
		onSome: (device) => ({ deviceType: device }),
	}),
	hasErrors: filters.errorsOnly,
	...Option.match(Option.fromUndefinedOr(filters.search), {
		onNone: () => undefined,
		onSome: (search) => ({ search }),
	}),
})

export const filtersOf = (query: URLSearchParams): SessionFilters => ({
	service: query.get("service") || undefined,
	browser: query.get("browser") || undefined,
	device: query.get("device") || undefined,
	errorsOnly: query.get("errors") === "1",
	search: query.get("q") || undefined,
})

/** (StartTime, SessionId): start times are millisecond-resolution, so ties are ordinary. */
export interface SessionCursor {
	readonly startTime: DateTime.Utc
	readonly sessionId: string
}

const toRow = (row: CH.SessionReplaysListOutput): SessionRow => ({
	sessionId: row.sessionId,
	startTime: row.startTime,
	durationMs: row.durationMs,
	status: row.status,
	lastActivityAt: row.lastActivityAt,
	userId: row.userId,
	userName: row.userName,
	userEmail: row.userEmail,
	urlInitial: row.urlInitial,
	browserName: row.browserName,
	osName: row.osName,
	deviceType: row.deviceType,
	pageViews: row.pageViews,
	clickCount: row.clickCount,
	errorCount: row.errorCount,
	traceCount: row.traceCount,
})

export const fetchSessionPage = (
	filters: SessionFilters,
	bounds: TimeBounds,
	cursor: SessionCursor | undefined,
	apiBase: string,
) =>
	Effect.map(
		queryRows(
			CH.compile(
				CH.sessionReplaysListQuery({
					limit: PAGE_SIZE,
					...Option.match(Option.fromUndefinedOr(cursor), {
						onNone: () => undefined,
						onSome: (cursor) => ({ cursor }),
					}),
					...queryFiltersOf(filters),
				}),
				localParams(bounds),
			),
			apiBase,
		),
		(rows) => Arr.map(rows, toRow),
	)

export const nextCursor = (page: ReadonlyArray<SessionRow>): SessionCursor | undefined => {
	const last = page.length === PAGE_SIZE ? page[Num.decrement(page.length)] : undefined
	return last ? { startTime: last.startTime, sessionId: last.sessionId } : undefined
}

export const fetchSessionFacets = (filters: SessionFilters, bounds: TimeBounds, apiBase: string) =>
	Effect.map(
		queryRows(
			CH.compileUnion(CH.sessionReplaysFacetsQuery(queryFiltersOf(filters)), localParams(bounds)),
			apiBase,
		),
		(rows): SessionFacets => {
			const pick = (facetType: string) =>
				Arr.map(
					Arr.filter(rows, (row) => row.facetType === facetType && row.name !== ""),
					(row) => ({ name: row.name, count: row.count }),
				)
			return {
				service: pick("service"),
				browser: pick("browser"),
				device: pick("device"),
				errorCount: Option.match(
					Arr.findFirst(rows, (row) => row.facetType === "error"),
					{ onNone: () => 0, onSome: (row) => row.count },
				),
			}
		},
	)
