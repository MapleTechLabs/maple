import { UptimeMonitorId } from "@maple/domain"
import { UPTIME_MONITOR_ID_ATTRIBUTE, UPTIME_SERVICE_NAME } from "@maple/domain/uptime"
import { quoteWhereValue } from "@maple/domain/where-clause"
import {
	UptimeMonitorPublicId,
	type V2UptimeMonitor,
	V2UptimeMonitorCreateParams,
	V2UptimeMonitorTestParams,
	V2UptimeMonitorUpdateParams,
} from "@maple/domain/http/v2"
import { Number as Num, Effect, Option, Ref, Schema } from "effect"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../platform/api-clients"
import { AppRoute, hrefOf } from "../../route/index"
import type { AlertsUptimeNewSearch } from "../../route/search"
import { withClause } from "../../pages/traces/list-edits"

// The uptime monitor reads and writes, as Effects the pages' Commands wrap, and their links.

export const UPTIME_LIST_LIMIT = 100

/** Pages read at most per list: 2000 monitors, far past any plan's allowance. */
const MAX_LIST_PAGES = 20

interface ListProgress {
	readonly rows: ReadonlyArray<V2UptimeMonitor>
	readonly cursor: string | null
	readonly pages: number
}

/** `uptimeMonitors.list`: every one of the org's monitors, newest first, following `next_cursor`. */
export const listMonitors = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	const progress = yield* Ref.make<ListProgress>({ rows: [], cursor: null, pages: 0 })
	const readPage = Effect.gen(function* () {
		const { rows, cursor, pages } = yield* Ref.get(progress)
		const response = yield* client.uptimeMonitors.list({
			query: { limit: UPTIME_LIST_LIMIT, ...(cursor === null ? undefined : { cursor }) },
		})
		const next = response.has_more ? response.next_cursor : null
		yield* Ref.set(progress, {
			rows: [...rows, ...response.data],
			cursor: next,
			pages: Num.increment(pages),
		})
		return next !== null && Num.increment(pages) < MAX_LIST_PAGES
	})
	yield* readPage.pipe(Effect.repeat({ while: (hasMore) => hasMore }))
	return (yield* Ref.get(progress)).rows
}).pipe(Effect.mapError(toLoadFailure))

export const retrieveMonitor = (id: UptimeMonitorId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.uptimeMonitors.retrieve({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

/** `enabled: false` pauses, `true` resumes. */
export const setMonitorEnabled = (id: UptimeMonitorId, enabled: boolean) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		return yield* client.uptimeMonitors.update({ params: { id }, payload: { enabled } })
	}).pipe(Effect.mapError(toLoadFailure))

export const deleteMonitor = (id: UptimeMonitorId) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		yield* client.uptimeMonitors.delete({ params: { id } })
	}).pipe(Effect.mapError(toLoadFailure))

/** Runs one HTTP check now with a config the caller built as plain data. */
export const testMonitorConfig = (raw: unknown) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const payload = yield* Schema.decodeUnknownEffect(V2UptimeMonitorTestParams)(raw)
		return yield* client.uptimeMonitors.test({ payload })
	}).pipe(Effect.mapError(toLoadFailure))

/** Creates a monitor, or updates `editingId`; the raw payload is validated before it is sent. */
export const saveMonitor = (editingId: UptimeMonitorId | null, raw: unknown) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		if (editingId !== null) {
			const payload = yield* Schema.decodeUnknownEffect(V2UptimeMonitorUpdateParams)(raw)
			return yield* client.uptimeMonitors.update({ params: { id: editingId }, payload })
		}
		const payload = yield* Schema.decodeUnknownEffect(V2UptimeMonitorCreateParams)(raw)
		return yield* client.uptimeMonitors.create({ payload })
	}).pipe(Effect.mapError(toLoadFailure))

/** The plan's monitor allowance is used up (402 `uptime_monitor_limit_reached`). */
export const LIMIT_REACHED_CODE = "uptime_monitor_limit_reached"

const encodePublicId = Schema.encodeSync(UptimeMonitorPublicId)

const decodePublicId = Schema.decodeUnknownOption(UptimeMonitorPublicId)

const decodeInternalId = Schema.decodeUnknownOption(UptimeMonitorId)

/** The `upm_…` id in a URL, or a raw UUID, as the internal id. */
export const monitorIdFromUrl = (raw: string): Option.Option<UptimeMonitorId> =>
	Option.orElse(decodePublicId(raw), () => decodeInternalId(raw))

export const monitorHref = (id: UptimeMonitorId): string =>
	hrefOf(AppRoute.AlertsUptimeMonitor({ monitorId: encodePublicId(id), search: {} }))

export const newMonitorHref = (search: typeof AlertsUptimeNewSearch.Type = {}): string =>
	hrefOf(AppRoute.AlertsUptimeNew({ search }))

export const editMonitorHref = (id: UptimeMonitorId): string =>
	newMonitorHref({ monitorId: encodePublicId(id) })

/** `uptime_monitors.retrieve` answers this for an id the org has no monitor under. */
export const MONITOR_NOT_FOUND_CODE = "uptime_monitor_not_found"

export const uptimeTabHref = (): string => hrefOf(AppRoute.AlertsSection({ section: "uptime", search: {} }))

/** Every check is a span in the `maple-uptime` service, namespace `maple-services`. */
export const UPTIME_SERVICE = UPTIME_SERVICE_NAME

/** The window's check spans of one monitor. */
export const uptimeTracesHref = (id: UptimeMonitorId, timePreset: string): string =>
	hrefOf(
		AppRoute.Traces({
			search: withClause(
				{ services: [UPTIME_SERVICE], timePreset },
				`resource.${UPTIME_MONITOR_ID_ATTRIBUTE} = ${quoteWhereValue(id)}`,
			),
		}),
	)

export const traceHref = (traceId: string): string => hrefOf(AppRoute.Trace({ traceId, search: {} }))
