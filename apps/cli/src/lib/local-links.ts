// Links into the UI `maple start` serves next to its API. The UI routes in the
// hash (`/#/traces/<id>`), and its logs page reads `range`, `service`,
// `severity` and `q` from the hash query.

import { timestampMs } from "./output"
import { Number as Num, DateTime, Option, Array as Arr, String as Str } from "effect"

/** The logs page's range picks, narrowest first (apps/local-ui/src/lib/time.ts). */
const UI_RANGES: ReadonlyArray<readonly [key: string, ms: number]> = [
	["1h", 3_600_000],
	["6h", Num.multiply(6, 3_600_000)],
	["24h", Num.multiply(24, 3_600_000)],
	["7d", Num.multiply(Num.multiply(7, 24), 3_600_000)],
	["30d", Num.multiply(Num.multiply(30, 24), 3_600_000)],
]

const uiBase = (baseUrl: string): string => `${Str.replace(/\/+$/, "")(baseUrl)}/#`

export const traceLink = (baseUrl: string, traceId: string): string =>
	`${uiBase(baseUrl)}/traces/${encodeURIComponent(traceId)}`

/**
 * The narrowest UI range that still reaches back to `startTime`. The UI's
 * windows end now, so an older `--start` widens it rather than missing rows.
 */
export const uiRangeFor = (
	startTime: string,
	nowMs: number = DateTime.nowUnsafe().epochMilliseconds,
): string => {
	const back = Num.subtract(nowMs, timestampMs(startTime))
	// `startTime` is whole seconds, so `--since 1h` reaches back up to 1h + 999ms.
	const fit = Arr.findFirst(UI_RANGES, ([, ms]) => Num.sum(ms, 1_000) >= back)
	return Number.isFinite(back) && Option.isSome(fit) ? fit.value[0] : "30d"
}

export const logsLink = (
	baseUrl: string,
	p: {
		readonly startTime: string
		readonly service: Option.Option<string>
		readonly severity: Option.Option<string>
		readonly search: Option.Option<string>
	},
	nowMs?: number,
): string => {
	const query = new URLSearchParams({
		range: uiRangeFor(p.startTime, nowMs),
		...Option.match(p.service, { onNone: () => undefined, onSome: (service) => ({ service }) }),
		...Option.match(p.severity, { onNone: () => undefined, onSome: (severity) => ({ severity }) }),
		...Option.match(p.search, { onNone: () => undefined, onSome: (q) => ({ q }) }),
	})
	return `${uiBase(baseUrl)}/logs?${query.toString()}`
}

/** Each row gets a `url` to its trace. */
export const withTraceLinks = <A extends { readonly traceId: string }>(
	baseUrl: string,
	rows: ReadonlyArray<A>,
): ReadonlyArray<A & { readonly url: string }> =>
	Arr.map(rows, (row) => ({ ...row, url: traceLink(baseUrl, row.traceId) }))

/** Logs with a trace get a `traceUrl`; logs carry no id the UI can open on its own. */
export const withLogTraceLinks = <A extends { readonly traceId: string }>(
	baseUrl: string,
	logs: ReadonlyArray<A>,
): ReadonlyArray<A & { readonly traceUrl?: string }> =>
	Arr.map(logs, (log) => (log.traceId === "" ? log : { ...log, traceUrl: traceLink(baseUrl, log.traceId) }))
