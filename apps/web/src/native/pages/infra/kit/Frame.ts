// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An infra page's time scope (Effect UI), as `page/kit/time-frame`: the header's picker, reset and
 * Reload, the window query's args, and Reload's spinner. Every infra page shares it; the page owns
 * its URL and its messages.
 */
import { Command } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { PresetValue, TimeSearch } from "../../../../page/kit/time-controls"
import { PRESET_VALUES } from "../../../../page/kit/time-range-picker"
import { TimeControls } from "../../../kit/TimeControls"
import { TimeRangePicker, type TimeSearchPatch } from "../../../kit/TimeRangePicker"
import type { InfraWindow } from "../../../queries/infra"

/** The Model fields the frame keeps: Reload's count and its spinner. */
export const FrameFields = { refreshVersion: Schema.Number, isReloading: Schema.Boolean }
export const initFrame = () => ({ refreshVersion: 0, isReloading: false })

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

/** How long Reload shows its spinner; `completed` carries the reload's version back. */
export const reloadSpin = <M>(name: string, completed: (version: number) => M) =>
	Command.make(name, { args: { version: Schema.Number } }, ({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), completed(version)),
	)

/** A picked window's search: a preset drops the absolute bounds. */
export const pickedSearch = <S extends TimeSearch>(search: S, patch: TimeSearchPatch): S => ({
	...search,
	...patch,
})

/** The reset's search: the default preset, no bounds. */
export const resetSearch = <S extends TimeSearch>(search: S, defaultPreset: PresetValue): S => ({
	...search,
	startTime: undefined,
	endTime: undefined,
	timePreset: defaultPreset,
})

export type FrameControlsOptions<M> = Readonly<{
	/** The picker's popover id (`infra-hosts-time-range`). */
	id: string
	search: TimeSearch
	defaultPreset: PresetValue
	window: InfraWindow | null
	isReloading: boolean
	/** True while the page's failure card shows, so its Try again is the only retry. */
	isFailed: boolean
	onReset: M
	onReload: M
	onPick: (patch: TimeSearchPatch) => M
	onReject: (maxRangeSeconds: number) => M
}>

/** The header's time cluster: picker, reset for a custom range, Reload. */
export const FrameControls = <M>(h: Html.H<M>, options: FrameControlsOptions<M>) =>
	TimeControls(h, {
		isReloadHidden: options.isFailed,
		search: options.search,
		defaultPreset: options.defaultPreset,
		window: options.window?.window ?? null,
		onReset: options.onReset,
		onReload: options.onReload,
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
				},
				onEmit: (event) =>
					event._tag === "PickedRange"
						? options.onPick(event.patch)
						: options.onReject(event.maxRangeSeconds),
			}),
	})
