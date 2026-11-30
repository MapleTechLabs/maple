import { formatWarehouseDateTime } from "@maple/query-engine"
import { inferBucketSeconds } from "@maple/ui/lib/format"
import { SEVERITY_ORDER } from "@maple/ui/lib/severity"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { Array as Arr, Option, Record as Rec } from "effect"
import { AsyncData } from "foldkit"
import { pagedRows } from "../../data/infinite-pages"
import type { LogVolumeBucket, LogsSearchPage } from "../log-source"
import type { LogRecord } from "../../ui/logs/log-row-view"
import type { Model, Pagination } from "./model"

export const PAGE_SIZE = 100
export const FETCH_THRESHOLD = 20
export const MAX_RETAINED_LOGS = 2_000
/**
 * The volume strip's bucket target. The bucket ladder is coarse, so 60 lands every window on
 * 40 to 90 columns: wide enough to draw evenly, where 150 gave 288 hairlines over a day.
 */
export const HISTOGRAM_TARGET_POINTS = 60

/** The tail holds while the sheet is open, or while hovering/scrolled. */
export const isInspectingOf = (model: Model): boolean =>
	model.isInspecting || (model.detail.dialog.isOpen && model.stream.rows.length > 0)

export const firstPageOf = (model: Model): LogsSearchPage | undefined =>
	Option.getOrUndefined(AsyncData.getData(model.firstPage.data))

/** The logs the stream shows: the first page then every later one, capped. */
export const allLogs = (
	firstPage: LogsSearchPage | undefined,
	pagination: Pagination,
): ReadonlyArray<LogRecord> =>
	pagedRows(firstPage?.logs ?? [], pagination.pages, (page) => page.logs, MAX_RETAINED_LOGS)

/** The cursor the next page starts after, `null` when the last page came back short. */
export const lastCursor = (firstPage: LogsSearchPage | undefined, pagination: Pagination): string | null =>
	pagination.pages.at(-1)?.cursor ?? (pagination.pages.length > 0 ? null : (firstPage?.cursor ?? null))

export const hasNextPage = (firstPage: LogsSearchPage | undefined, pagination: Pagination): boolean =>
	allLogs(firstPage, pagination).length < MAX_RETAINED_LOGS &&
	!pagination.isStopped &&
	lastCursor(firstPage, pagination) !== null

/** The stream has nothing to show: the first page came back empty (patterns mode has its own list). */
export const isListEmpty = (model: Model): boolean =>
	Option.exists(AsyncData.getData(model.firstPage.data), (page) => page.logs.length === 0)

/**
 * The dragged buckets as a window, the right edge widened by one bucket so the last bar is in.
 * `undefined` for a click without a drag or an unreadable bucket.
 */
export const brushRange = (
	left: string,
	right: string,
	buckets: ReadonlyArray<LogVolumeBucket>,
): { startTime: string; endTime: string } | undefined => {
	const leftMs = toEpochMs(left)
	const rightMs = toEpochMs(right)
	if (Number.isNaN(leftMs) || Number.isNaN(rightMs) || leftMs === rightMs) return undefined
	const bucketMs = (inferBucketSeconds(buckets) ?? 300) * 1000
	return {
		startTime: formatWarehouseDateTime(Math.min(leftMs, rightMs)),
		endTime: formatWarehouseDateTime(Math.max(leftMs, rightMs) + bucketMs),
	}
}

/** Known severities in `SEVERITY_ORDER`, then any others in arrival order. */
export const volumeSeriesKeys = (buckets: ReadonlyArray<LogVolumeBucket>): ReadonlyArray<string> => {
	const seen = new Set(Arr.flatMap(buckets, (bucket) => Rec.keys(bucket.counts)))
	const known = Arr.filter(SEVERITY_ORDER, (severity) => seen.has(severity))
	return [...known, ...Arr.filter([...seen], (key) => !known.includes(key))]
}

export const volumeTotal = (buckets: ReadonlyArray<LogVolumeBucket>): number =>
	Arr.reduce(buckets, 0, (sum, bucket) => sum + Arr.reduce(Rec.values(bucket.counts), 0, (s, v) => s + v))
