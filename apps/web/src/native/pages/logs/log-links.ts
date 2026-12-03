import type { SpanId, TraceId } from "@maple/domain"
import { AppRoute, hrefOf } from "../../../route"

// The stream prints a link per row on every render; printing one costs a schema encode.
const logHrefs = new Map<string, string>()
const MAX_LOG_HREFS = 10_000

export const logPageHref = (logKey: string): string => {
	const known = logHrefs.get(logKey)
	if (known !== undefined) return known
	if (logHrefs.size >= MAX_LOG_HREFS) logHrefs.clear()
	const href = hrefOf(AppRoute.Log({ logId: logKey }))
	logHrefs.set(logKey, href)
	return href
}

export const LOG_PAGE_PATH = logPageHref("")

/** The trace page at the log's instant (the page selects no span from a log). */
export const logTraceHref = (traceId: TraceId, _spanId: SpanId | undefined, timestamp: string): string =>
	hrefOf(AppRoute.Trace({ traceId, search: { t: timestamp } }))
