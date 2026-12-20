import { cloudflareDatasetUnavailable } from "@maple/domain/cloudflare-analytics"
import { Number as Num, Array as Arr, Option, Schema } from "effect"
import { DatasetSettings, WORKERS_DATASET, zoneChunkSizeFor } from "./queries"
import {
	type CloudflareAnalyticsStateRow,
	type DatasetDef,
	DATASET_BY_ID,
	ZONE_DATASETS,
	ACCOUNT_DATASETS,
} from "./datasets"

const BUCKET_MS = Num.multiply(5, 60_000)
/** Never query buckets younger than this — ABR data needs a few minutes to become complete. */
export const SAFETY_LAG_MS = Num.multiply(10, 60_000)
/**
 * A caught-up row waits until this much is pending before its next head poll. Cloudflare's
 * limiter charges per zone x dataset, not per time span, so a 15-min window costs the same as a
 * 5-min one: polling every third tick cuts steady-state spend 3x.
 */
const MIN_HEAD_WINDOW_MS = Num.multiply(15, 60_000)
/** How far back the first poll reaches (further bounded by the plan's `notOlderThan`). */
export const BACKFILL_MS = Num.multiply(Num.multiply(24, 60), 60_000)
/** How far a backlogged head may lag before its oldest buckets are skipped (see `headFloor`). */
const HEAD_MAX_LAG_MS = Num.multiply(Num.multiply(Num.multiply(3, 24), 60), 60_000)
/**
 * Max window per GraphQL call. 12 buckets × worst-case ~200 (cacheStatus × status) groups stays
 * comfortably under Cloudflare's 5000-rows-per-selection cap.
 */
const MAX_WINDOW_MS = Num.multiply(60, 60_000)
/**
 * Adaptive per-GRANT call cap per tick (additive increase, multiplicative decrease). Cloudflare
 * meters GraphQL per holder (300 queries per 5 min by default) and returns no remaining-budget
 * signal, while other traffic on the customer's login shares that limit. So a fixed cap is either
 * far below the real limit (slow backfill) or above what's left (rate-limited every tick). The
 * cap is shared across a grant's accounts (`planAccountBudgets`) and persisted on the org's
 * workers anchor rows: a rate-limited tick halves it, a tick that spent it grows it by a step.
 */
const GRANT_CAP_INITIAL = 60
const GRANT_CAP_FLOOR = 5
/** Half the default 300/5min holder limit, so our own polling never takes all of it. */
const GRANT_CAP_CEILING = 150
const GRANT_CAP_STEP = 5
const SETTINGS_TTL_MS = Num.multiply(Num.multiply(24, 60), 60_000)
export const floorToBucket = (ms: number) => Num.subtract(ms, Num.remainder(ms, BUCKET_MS))

interface PollWindow {
	readonly start: number
	readonly end: number
}

interface ParsedSettings {
	readonly notOlderThanMs: number | null
	readonly maxDurationMs: number | null
}

const decodeStoredSettings = Schema.decodeUnknownOption(Schema.fromJsonString(DatasetSettings))

const parseStoredSettings = (settingsJson: string | null): ParsedSettings => {
	if (!settingsJson) return { notOlderThanMs: null, maxDurationMs: null }
	return Option.match(decodeStoredSettings(settingsJson), {
		onNone: () => ({ notOlderThanMs: null, maxDurationMs: null }),
		onSome: (parsed) => ({
			notOlderThanMs:
				typeof parsed.notOlderThan === "number" ? Num.multiply(parsed.notOlderThan, 1000) : null,
			maxDurationMs:
				typeof parsed.maxDuration === "number" ? Num.multiply(parsed.maxDuration, 1000) : null,
		}),
	})
}

/** Per-query window cap: never exceed {@link MAX_WINDOW_MS}, and honor the plan's `maxDuration`. */
const maxWindowMs = (row: CloudflareAnalyticsStateRow): number => {
	const settings = parseStoredSettings(row.settingsJson)
	return Num.ReducerMin.combine(MAX_WINDOW_MS, settings.maxDurationMs ?? MAX_WINDOW_MS)
}

/** Oldest bucket the backfill may reach: the 24h floor, further bounded by the plan's `notOlderThan`. */
const backfillFloor = (row: CloudflareAnalyticsStateRow, now: number): number => {
	const settings = parseStoredSettings(row.settingsJson)
	const retentionFloor =
		settings.notOlderThanMs != null
			? Num.sum(floorToBucket(Num.subtract(now, settings.notOlderThanMs)), BUCKET_MS)
			: null
	const start = floorToBucket(Num.subtract(Num.subtract(now, SAFETY_LAG_MS), BACKFILL_MS))
	return retentionFloor != null ? Num.ReducerMax.combine(start, retentionFloor) : start
}

/**
 * Oldest bucket a lagging head may read. With a known plan retention it reaches back to that
 * retention (at most {@link HEAD_MAX_LAG_MS}), so a backlog past the 24h backfill floor keeps
 * draining instead of skipping unread buckets. Unknown retention keeps the backfill floor.
 */
const headFloor = (row: CloudflareAnalyticsStateRow, now: number): number => {
	const { notOlderThanMs } = parseStoredSettings(row.settingsJson)
	if (notOlderThanMs == null) return backfillFloor(row, now)
	return Num.ReducerMax.combine(
		floorToBucket(Num.subtract(Num.subtract(now, SAFETY_LAG_MS), HEAD_MAX_LAG_MS)),
		Num.sum(floorToBucket(Num.subtract(now, notOlderThanMs)), BUCKET_MS),
	)
}

/**
 * HEAD window — the newest un-ingested slice, fetched FIRST every tick so a freshly-connected
 * integration surfaces near-live data within one tick. The first poll (null watermark) grabs just
 * the newest window; steady state is the `[watermark, horizon]` delta once it reaches
 * {@link MIN_HEAD_WINDOW_MS}. Null until then.
 *
 * A backlogged window ends on a multiple of the window size, so zones whose watermarks drifted
 * apart (one chunk rate-limited, its siblings not) share windows again and batch into full documents.
 */
const headWindow = (row: CloudflareAnalyticsStateRow, now: number): PollWindow | null => {
	const effectiveEnd = floorToBucket(Num.subtract(now, SAFETY_LAG_MS))
	const window = maxWindowMs(row)
	const start = floorToBucket(
		Num.ReducerMax.combine(row.watermarkAt ?? Num.subtract(effectiveEnd, window), headFloor(row, now)),
	)
	const fullEnd = Num.sum(start, window)
	if (fullEnd >= effectiveEnd) {
		return Num.subtract(effectiveEnd, start) < Num.ReducerMin.combine(MIN_HEAD_WINDOW_MS, window)
			? null
			: { start, end: effectiveEnd }
	}
	const grid = floorToBucket(window)
	return { start, end: grid < BUCKET_MS ? fullEnd : Num.subtract(fullEnd, Num.remainder(fullEnd, grid)) }
}

/**
 * BACKFILL window — the next older history slice, walking DOWN from the backfill frontier toward
 * {@link backfillFloor}. Null until the first head poll seeds `backfillAt`, and once history is
 * complete. Planned after the head pass so it only consumes leftover call budget.
 */
const backfillWindow = (row: CloudflareAnalyticsStateRow, now: number): PollWindow | null => {
	if (row.backfillAt == null) return null
	const floor = backfillFloor(row, now)
	const end = floorToBucket(row.backfillAt)
	if (end <= floor) return null
	const start = Num.ReducerMax.combine(floorToBucket(Num.subtract(end, maxWindowMs(row))), floor)
	if (end <= start) return null
	return { start, end }
}

/** One dataset's slice of a batched GraphQL document. */
export interface WorkPart {
	readonly dataset: DatasetDef
	readonly rows: CloudflareAnalyticsStateRow[]
}

export interface WorkItem {
	readonly scope: "zone" | "account"
	/** Datasets sharing this document, in registry order (stable document shape). */
	readonly parts: ReadonlyArray<WorkPart>
	readonly window: PollWindow
	readonly withQuantiles: boolean
	/** Which frontier this window advances — head items are planned (and thus polled) before backfill. */
	readonly phase: "head" | "backfill"
}

/**
 * Plan one poll round. The HEAD pass (newest windows) is emitted before the BACKFILL pass so the
 * caller spends its per-tick call budget on live data first and history second. Head items run
 * oldest window first, so a dataset or zone the budget cut short last tick (its watermark now the
 * oldest) leads the next one instead of losing to the same zone documents forever. Within each pass,
 * all rows sharing an identical (window, quantile-flag) — the steady state — merge into ONE
 * GraphQL document per scope, with each dataset contributing aliased selections: GROUP_LIMIT is
 * per selection, so batching datasets costs nothing on the row cap and keeps the steady-state
 * call count at one zone document per 10-zone chunk plus one account document. A newly-added
 * dataset backfills through its own (differing-window) documents until it converges. Zone-scoped
 * documents are capped at Cloudflare's 10-zones-per-query limit.
 */
export const buildWorkItems = (rows: ReadonlyArray<CloudflareAnalyticsStateRow>, now: number): WorkItem[] => {
	const planPass = (
		phase: WorkItem["phase"],
		selectWindow: (row: CloudflareAnalyticsStateRow, now: number) => PollWindow | null,
	): WorkItem[] => {
		const items: WorkItem[] = []
		for (const scope of ["zone", "account"] as const) {
			const groups = new Map<
				string,
				{
					byDataset: Map<string, CloudflareAnalyticsStateRow[]>
					window: PollWindow
					withQuantiles: boolean
				}
			>()
			for (const row of rows) {
				const dataset = DATASET_BY_ID.get(row.dataset)
				if (!dataset || dataset.scope !== scope || !row.enabled) continue
				const window = selectWindow(row, now)
				if (window == null) continue
				const key = `${window.start}:${window.end}:${row.quantilesAvailable}`
				let group = groups.get(key)
				if (!group) {
					group = { byDataset: new Map(), window, withQuantiles: row.quantilesAvailable }
					groups.set(key, group)
				}
				const list = group.byDataset.get(dataset.id)
				if (list) list.push(row)
				else group.byDataset.set(dataset.id, [row])
			}
			const scopeDatasets = scope === "zone" ? ZONE_DATASETS : ACCOUNT_DATASETS
			for (const group of groups.values()) {
				if (scope === "account") {
					const parts = Arr.flatMap(scopeDatasets, (dataset) => {
						const datasetRows = group.byDataset.get(dataset.id)
						return datasetRows ? [{ dataset, rows: datasetRows }] : []
					})
					if (parts.length > 0) {
						items.push({
							scope,
							parts,
							window: group.window,
							withQuantiles: group.withQuantiles,
							phase,
						})
					}
					continue
				}
				const zoneIds = [
					...new Set(Arr.map([...group.byDataset.values()].flat(), (row) => row.zoneId)),
				].sort()
				// Every aliased selection a dataset adds to the shared `zones` node counts as a
				// query node, and Cloudflare rejects the document on `zones × nodes`, not on zones
				// or datasets alone — so the chunk has to shrink by total aliases batched together.
				const nodeCount = Arr.reduce(scopeDatasets, 0, (sum, dataset) =>
					group.byDataset.has(dataset.id) ? Num.sum(sum, dataset.aliases.length) : sum,
				)
				for (const chunk of Arr.chunksOf(zoneIds, zoneChunkSizeFor(nodeCount))) {
					const chunkSet = new Set(chunk)
					const parts = Arr.flatMap(scopeDatasets, (dataset) => {
						const datasetRows = Arr.filter(group.byDataset.get(dataset.id) ?? [], (row) =>
							chunkSet.has(row.zoneId),
						)
						return datasetRows.length > 0 ? [{ dataset, rows: datasetRows }] : []
					})
					if (parts.length > 0) {
						items.push({
							scope,
							parts,
							window: group.window,
							withQuantiles: group.withQuantiles,
							phase,
						})
					}
				}
			}
		}
		return items
	}
	// Stable sort: equal windows keep the zone-then-account registry order.
	const head = [...planPass("head", headWindow)].sort((a, b) =>
		Num.subtract(a.window.start, b.window.start),
	)
	return [...head, ...planPass("backfill", backfillWindow)]
}

/** One account's slice of the grant's tick: the cumulative call count it may spend up to. */
interface AccountBudget {
	readonly accountId: string
	readonly callLimit: number
}

/**
 * Split the grant's per-tick call budget across its accounts, which poll sequentially. Accounts
 * go oldest head watermark first, and each one reserves a fair share (capped at its pending head
 * work, zero when it has none) that the accounts before it may not spend. Without the reservation the first account in
 * status order spent the whole budget and the others got no calls for days. Unreserved calls
 * still go to whoever needs them, so a busy account keeps its throughput when its siblings are idle.
 */
export const planAccountBudgets = (
	accountIds: ReadonlyArray<string>,
	rows: ReadonlyArray<CloudflareAnalyticsStateRow>,
	now: number,
	grantCap: number,
	zoneSettings: ReadonlyMap<string, ZoneWatchSettings>,
): Array<AccountBudget> => {
	// Zero once accounts outnumber the budget: then the oldest-first order alone rotates them.
	const fairShare = Math.floor(Num.divideUnsafe(grantCap, Num.ReducerMax.combine(1, accountIds.length)))
	const planned = Arr.map(accountIds, (accountId) => {
		const accountRows = Arr.filter(rows, (row) => row.accountId === accountId)
		const head = Arr.filter(buildWorkItems(accountRows, now), (item) => item.phase === "head")
		// A caught-up account reserves nothing, so its idle share stays with the busy siblings.
		// First discovery or a stale settings probe still needs a call even without head work.
		const needsCall =
			accountRows.length === 0 ||
			head.length > 0 ||
			Arr.some(accountRows, (row) =>
				needsSettingsProbe(row, zoneSettings.get(accountId) ?? WATCH_ALL_ZONES, now),
			)
		return {
			accountId,
			oldest: Arr.reduce(head, Infinity, (min, item) => Num.ReducerMin.combine(min, item.window.start)),
			reserve: needsCall
				? Num.ReducerMin.combine(fairShare, Num.ReducerMax.combine(1, head.length))
				: 0,
		}
	}).sort((a, b) => (a.oldest === b.oldest ? 0 : a.oldest < b.oldest ? -1 : 1))
	return Arr.map(planned, ({ accountId }, index) => ({
		accountId,
		callLimit: Num.subtract(
			grantCap,
			Arr.reduce(planned.slice(Num.increment(index)), 0, (sum, account) =>
				Num.sum(sum, account.reserve),
			),
		),
	}))
}

const clampGrantCap = (cap: number) =>
	Num.ReducerMin.combine(GRANT_CAP_CEILING, Num.ReducerMax.combine(GRANT_CAP_FLOOR, cap))

/** The org's current cap: the lowest one stored on its workers anchor rows, else the start value. */
export const grantCapOf = (rows: ReadonlyArray<CloudflareAnalyticsStateRow>): number => {
	const stored = Arr.flatMap(rows, (row) =>
		row.dataset === WORKERS_DATASET && row.zoneId === "" && row.grantCallCap !== null
			? [row.grantCallCap]
			: [],
	)
	return clampGrantCap(stored.length === 0 ? GRANT_CAP_INITIAL : Num.ReducerMin.combineAll(stored))
}

/**
 * The cap for the next tick. Only a tick that spent its whole cap grows it: a caught-up org
 * never tested the higher cap, and growing it anyway would let the next backlog jump to the
 * ceiling in one burst.
 */
export const nextGrantCap = (
	cap: number,
	tick: { readonly rateLimited: boolean; readonly callsMade: number },
) =>
	clampGrantCap(
		tick.rateLimited
			? Math.floor(Num.divideUnsafe(cap, 2))
			: tick.callsMade >= cap
				? Num.sum(cap, GRANT_CAP_STEP)
				: cap,
	)

/** The customer's zone choice for one account. An account without a stored row watches everything. */
export interface ZoneWatchSettings {
	readonly watchNewZones: boolean
	readonly zoneOverrides: Readonly<Record<string, boolean>>
}

export const WATCH_ALL_ZONES: ZoneWatchSettings = { watchNewZones: true, zoneOverrides: {} }

export const isZoneWatched = (settings: ZoneWatchSettings, zoneId: string): boolean =>
	settings.zoneOverrides[zoneId] ?? settings.watchNewZones

/**
 * A row whose cached settings are older than the TTL and that the settings refresh will query:
 * enabled, or denied by its cached settings (so the daily refresh can see it come back), and for a
 * zone dataset only while the customer still watches the zone.
 */
export const needsSettingsProbe = (
	row: CloudflareAnalyticsStateRow,
	watch: ZoneWatchSettings,
	now: number,
): boolean =>
	(row.enabled || cloudflareDatasetUnavailable(row.settingsJson)) &&
	(DATASET_BY_ID.get(row.dataset)?.scope !== "zone" || isZoneWatched(watch, row.zoneId)) &&
	(row.settingsFetchedAt == null || Num.subtract(now, row.settingsFetchedAt) > SETTINGS_TTL_MS)
