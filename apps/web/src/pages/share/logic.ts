/**
 * The share page's window and batch protocol, as pure functions over its Model: what the board
 * shows, which tiles a frame sends (in batches of four, one batch in flight), and how an answer,
 * a reload and an auto-refresh tick move the queue. The component's `update` runs a `FetchBatch`
 * for each `fetch` a step returns.
 */
import { encodeJson } from "@maple/views/data/request-key"
import { TimeRangeSchema } from "@maple/domain/http"
import { resolveTimeRangeWindow } from "@maple/query-client"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { formatTimeRangeInTimezone } from "@maple/ui/lib/timezone-format"
import { Number as Num, Array as Arr, Option, Record as Rec, Schema } from "effect"
import { resolveRefreshIntervalSeconds, variableValuesFromSearch } from "../../route/dashboard-controls"
import { validTimeZone } from "../../platform/time-zone"
import type {
	QueuedBatch,
	ShareModel,
	ShareSearchValue,
	SharedDashboard,
	ShareWindow,
	WidgetState,
} from "./def"

const BATCH_MAX = 4
const DEFAULT_SHARE_TIME_RANGE = { type: "relative", value: "1h" } as const
const decodeTimeRange = Schema.decodeUnknownOption(TimeRangeSchema)

export const DATA_UNAVAILABLE_MESSAGE = "Couldn't load this data."

/** One `/v2/share/widget-data` call: the batch, its id and the token. */
export type FetchArgs = QueuedBatch & Readonly<{ token: string; batchId: number }>

/** The next Model, and the batch to send now, if any. */
export type Step = Readonly<{ model: ShareModel; fetch: FetchArgs | null }>

/** The zone the share page resolves and draws in: the link's valid `?tz=`, else the page's own. */
export const shareTimeZoneOf = (search: ShareSearchValue, pageTimeZone: string): string =>
	search.tz === undefined ? pageTimeZone : Option.getOrElse(validTimeZone(search.tz), () => pageTimeZone)

/** `?from`/`?to`, then `?range`, then the board's own range. `null` until the clock is read. */
export const resolveShareWindow = (
	model: ShareModel,
	search: ShareSearchValue,
	share: SharedDashboard,
	pageTimeZone: string,
): ShareWindow | null => {
	if (model.nowMs === 0) return null
	const options = {
		snap: model.clockRead !== "Reload",
		nowMs: model.nowMs,
		timeZone: shareTimeZoneOf(search, pageTimeZone),
	}
	// A link sent after a drag-zoom carries ISO bounds, which the share API refuses.
	const pinned = Option.flatMapNullishOr(
		decodeTimeRange({ type: "absolute", startTime: search.from, endTime: search.to }),
		(range) => resolveTimeRangeWindow(range, options),
	)
	if (Option.isSome(pinned)) {
		const { startTime, endTime } = pinned.value
		return {
			startTime,
			endTime,
			label: formatTimeRangeInTimezone(startTime, endTime, { timeZone: options.timeZone }),
		}
	}
	if (search.range !== undefined) {
		const range = resolveTimeRangeWindow({ type: "relative", value: search.range }, options)
		if (range !== null) return { ...range, label: presetLabel(search.range) }
	}
	const timeRange = Option.getOrElse(
		decodeTimeRange(share.dashboard.timeRange),
		() => DEFAULT_SHARE_TIME_RANGE,
	)
	const resolved =
		resolveTimeRangeWindow(timeRange, options) ??
		resolveTimeRangeWindow(DEFAULT_SHARE_TIME_RANGE, options)
	if (resolved === null) return null
	return {
		...resolved,
		label:
			timeRange.type === "relative"
				? presetLabel(timeRange.value)
				: formatTimeRangeInTimezone(resolved.startTime, resolved.endTime, {
						timeZone: options.timeZone,
					}),
	}
}

/** The URL's cadence, else the board's saved one. */
export const refreshSecondsOf = (search: ShareSearchValue, share: SharedDashboard | null): number =>
	resolveRefreshIntervalSeconds(search.refresh, share?.dashboard.refreshIntervalSeconds)

const liveBatches = (
	batches: ReadonlyArray<QueuedBatch>,
	requested: ShareModel["requested"],
): ReadonlyArray<QueuedBatch> =>
	Arr.flatMap(batches, (batch) => {
		const requests = Arr.filter(batch.requests, (request) => requested[request.widgetId] === request.key)
		return requests.length === 0 ? [] : [{ ...batch, requests }]
	})

/** What `flush` and `reload` read besides the Model. */
export type FlushInputs = Readonly<{
	token: string
	search: ShareSearchValue
	share: SharedDashboard | null
	pageTimeZone: string
}>

/** Every reported widget whose request key moved, in batches of four. */
export const flush = (model: ShareModel, inputs: FlushInputs): Step => {
	const { share } = inputs
	const window =
		share === null ? null : resolveShareWindow(model, inputs.search, share, inputs.pageTimeZone)
	if (share === null || window === null) return { model, fetch: null }
	const variableValues = { ...variableValuesFromSearch(inputs.search) }
	const variablesKey = encodeJson(variableValues)
	const pending = Arr.flatMap(share.dashboard.widgets, (widget) => {
		const maxDataPoints = model.options[widget.id]
		if (maxDataPoints === undefined) return []
		// A pinned range moves on its own grid step, so a tick refetches the tile when it does.
		const pinned =
			widget.timeRange === undefined
				? null
				: resolveTimeRangeWindow(widget.timeRange, {
						snap: model.clockRead !== "Reload",
						nowMs: model.nowMs,
					})
		const key = encodeJson([window.startTime, window.endTime, variablesKey, maxDataPoints, pinned])
		return model.requested[widget.id] === key
			? []
			: [{ widgetId: widget.id, key, maxDataPoints, transform: widget.dataSource.transform }]
	})
	if (pending.length === 0) return { model, fetch: null }
	const batches = Arr.map(Arr.chunksOf(pending, BATCH_MAX), (requests) => ({
		startTime: window.startTime,
		endTime: window.endTime,
		variableValues,
		requests,
	}))
	const [first, ...rest] = batches
	const requested = {
		...model.requested,
		...Rec.fromEntries(Arr.map(pending, (request) => [request.widgetId, request.key])),
	}
	const loading: WidgetState = { _tag: "Loading" }
	return {
		model: {
			...model,
			requested,
			states: {
				...model.states,
				...Rec.fromEntries(
					Arr.map(
						Arr.filter(pending, (request) => model.states[request.widgetId] === undefined),
						(request) => [request.widgetId, loading],
					),
				),
			},
			queuedBatches: [...liveBatches(model.queuedBatches, requested), ...rest],
			sentBatchId: first === undefined ? model.sentBatchId : Num.increment(model.sentBatchId),
		},
		fetch:
			first === undefined
				? null
				: { token: inputs.token, batchId: Num.increment(model.sentBatchId), ...first },
	}
}

/** A tick keeps the snapped window: only failed tiles and tiles whose window moved refetch. */
export const reload = (model: ShareModel, inputs: FlushInputs): Step => {
	const requested =
		model.clockRead === "Reload"
			? {}
			: Rec.filter(model.requested, (key, widgetId) => model.failedKeys[widgetId] !== key)
	return flush({ ...model, requested, failedKeys: {} }, inputs)
}

export type BatchAnswer = Readonly<{
	batchId: number
	keys: Readonly<Record<string, string>>
	states: Readonly<Record<string, WidgetState>>
	variables?: Readonly<Record<string, string>> | undefined
}>

/** A batch answered: its live tiles settle, and the batch sent last sends the next one queued. */
export const completeBatch = (model: ShareModel, token: string, answer: BatchAnswer): Step => {
	const { batchId, keys, states, variables } = answer
	// Only the batch sent last advances the queue, so a reload's batches never overlap.
	const isCurrent = batchId === model.sentBatchId
	const [next, ...rest] = isCurrent ? liveBatches(model.queuedBatches, model.requested) : []
	// A widget the answer left out settles as a failure instead of loading forever.
	const missing: WidgetState = { _tag: "Error", message: DATA_UNAVAILABLE_MESSAGE, kind: "runtime" }
	const settled = {
		...Rec.fromEntries(Arr.map(Rec.keys(keys), (widgetId) => [widgetId, missing])),
		...states,
	}
	const live = Arr.filter(
		Rec.toEntries(settled),
		([widgetId]) => model.requested[widgetId] === keys[widgetId],
	)
	const failedKeys = Arr.reduce(live, model.failedKeys, (failed, [widgetId, state]) =>
		state._tag === "Error"
			? { ...failed, [widgetId]: keys[widgetId] ?? "" }
			: Rec.remove(failed, widgetId),
	)
	return {
		model: {
			...model,
			queuedBatches: isCurrent ? rest : model.queuedBatches,
			sentBatchId: next === undefined ? model.sentBatchId : Num.increment(model.sentBatchId),
			// A batch whose widgets all moved on is skipped whole, its variables included.
			variables: live.length > 0 && variables !== undefined ? variables : model.variables,
			failedKeys,
			states: { ...model.states, ...Rec.fromEntries(live) },
		},
		fetch: next === undefined ? null : { token, batchId: Num.increment(model.sentBatchId), ...next },
	}
}
