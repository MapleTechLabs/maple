/**
 * An infra page's time scope (Effect UI), as `page/kit/time-frame`: the header's picker, reset and
 * Reload, the window query's args, and Reload's spinner. Every infra page shares it; the page owns
 * its URL and its messages.
 */
import type { Html } from "effect/ui/html"
import { AsyncResult } from "effect/reactivity"
import type { PresetValue, TimeSearch } from "../../../kit/time-controls"
import { PRESET_VALUES } from "../../../kit/time-range-picker"
import { TimeControls } from "../../../kit/TimeControls"
import { TimeRangePicker, type TimeSearchPatch } from "../../../kit/TimeRangePicker"
import type { FrameMessageConstructors } from "../../../kit/time-frame"
import type { InfraWindow } from "../../../queries/infra"

export {
	FrameFields,
	frameHandlers,
	FrameMessageFields,
	initFrame,
	reloadSpin,
} from "../../../kit/time-frame"

/** The window query's args for the URL's range, the page's default preset and the viewer's zone. */
export const windowArgs = (
	search: TimeSearch,
	defaultPreset: PresetValue,
	timeZone: string,
	refreshVersion: number,
) => ({
	startTime: search.startTime,
	endTime: search.endTime,
	preset: search.timePreset ?? defaultPreset,
	timeZone,
	refreshVersion,
})

/** The resolved window, or none while it resolves. */
export const windowOf = (result: AsyncResult.AsyncResult<InfraWindow>): InfraWindow | null =>
	AsyncResult.isSuccess(result) ? result.value : null

type FrameControlsCallbacks<M> =
	| Readonly<{
			messages: FrameMessageConstructors<M>
			onReset?: undefined
			onReload?: undefined
			onPick?: undefined
			onReject?: undefined
	  }>
	| Readonly<{
			messages?: undefined
			onReset: M
			onReload: M
			onPick: (patch: TimeSearchPatch) => M
			onReject: (maxRangeSeconds: number) => M
	  }>

export type FrameControlsOptions<M> = Readonly<{
	/** The picker's popover id (`infra-hosts-time-range`). */
	id: string
	search: TimeSearch
	defaultPreset: PresetValue
	window: InfraWindow | null
	timeZone: string
	isReloading: boolean
	/** True while the page's failure card shows, so its Try again is the only retry. */
	isFailed: boolean
}> &
	FrameControlsCallbacks<M>

/** The header's time cluster: picker, reset for a custom range, Reload. */
export const FrameControls = <M>(h: Html.H<M>, options: FrameControlsOptions<M>) => {
	const onReset = options.messages ? options.messages.ClickedResetTimeRange() : options.onReset
	const onReload = options.messages ? options.messages.ClickedReload() : options.onReload
	const onPick = options.messages
		? (patch: TimeSearchPatch) => options.messages.PickedTimeRange({ patch })
		: options.onPick
	const onReject = options.messages
		? (maxRangeSeconds: number) => options.messages.RejectedTimeRange({ maxRangeSeconds })
		: options.onReject
	return TimeControls(h, {
		isReloadHidden: options.isFailed,
		search: options.search,
		defaultPreset: options.defaultPreset,
		window: options.window?.window ?? null,
		timeZone: options.timeZone,
		onReset,
		onReload,
		isReloading: options.isReloading,
		trigger: (label) =>
			TimeRangePicker(h, {
				props: {
					id: options.id,
					label,
					selectedPreset:
						options.search.timePreset ??
						(options.search.startTime === undefined ? options.defaultPreset : undefined),
					presets: PRESET_VALUES,
					startTime: options.search.startTime,
					endTime: options.search.endTime,
				},
				onEmit: (event) =>
					event._tag === "PickedRange" ? onPick(event.patch) : onReject(event.maxRangeSeconds),
			}),
	})
}
