/**
 * An infra page's time scope (Effect UI), as `page/kit/time-frame`: the header's picker, reset and
 * Reload, the window query's args, and Reload's spinner. Every infra page shares it; the page owns
 * its URL and its messages.
 */
import { Command, type Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Number as Num, Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type Navigate, ShowToast } from "../../../app-requests"
import type { PresetValue, TimeSearch } from "../../../kit/time-controls"
import { PRESET_VALUES } from "../../../kit/time-range-picker"
import { TimeControls } from "../../../kit/TimeControls"
import { rejectedRangeTitle, TimeRangePicker, TimeSearchPatch } from "../../../kit/TimeRangePicker"
import type { InfraWindow } from "../../../queries/infra"

/** The Model fields the frame keeps: Reload's count and its spinner. */
export const FrameFields = { refreshVersion: Schema.Number, isReloading: Schema.Boolean }
export const initFrame = () => ({ refreshVersion: 0, isReloading: false })

export interface FrameModel {
	readonly refreshVersion: number
	readonly isReloading: boolean
}

/** The five message variants every framed page handles. */
export const FrameMessageFields = {
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
} as const

export interface FrameMessageConstructors<M> {
	readonly ClickedResetTimeRange: () => M
	readonly ClickedReload: () => M
	readonly PickedTimeRange: (args: { readonly patch: TimeSearchPatch }) => M
	readonly RejectedTimeRange: (args: { readonly maxRangeSeconds: number }) => M
}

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

/** The five standard update handlers shared by every framed page. */
export const frameHandlers = <
	Msg,
	const ReloadCmds extends ReadonlyArray<Command.Command<Msg | Component.Noop, unknown>>,
	SpinCmd extends Command.Command<Msg | Component.Noop, unknown>,
	Props extends { readonly search: TimeSearch } = { readonly search: TimeSearch },
	Search extends Props["search"] = Props["search"],
>(options: {
	readonly props?: { readonly Type: Props }
	readonly message: { readonly Type: Msg }
	readonly defaultPreset: PresetValue
	readonly navigate: (search: Search, props: Props) => Command.Command<Component.Noop, Navigate>
	readonly reload: (props: Props) => ReloadCmds
	readonly completeSpin: (version: number) => SpinCmd
}) => ({
	ClickedReload: <
		Model extends FrameModel,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L> & {
			readonly model: Model
			readonly props: Props & { readonly search: Search }
		},
	>(
		$: U,
	) => {
		const refreshVersion = Num.increment($.model.refreshVersion)
		return $.set({ ...$.model, refreshVersion, isReloading: true }).run(
			...options.reload($.props),
			options.completeSpin(refreshVersion),
		)
	},
	CompletedReloadSpin: <
		Model extends FrameModel,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L> & { readonly model: Model },
	>(
		$: U,
		{ version }: { readonly version: number },
	) => (version === $.model.refreshVersion ? $.set({ ...$.model, isReloading: false }) : $.model),
	ClickedResetTimeRange: <
		Model extends FrameModel,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L> & {
			readonly props: Props & { readonly search: Search }
		},
	>(
		$: U,
	) => $.run(options.navigate(resetSearch($.props.search, options.defaultPreset), $.props)),
	PickedTimeRange: <
		Model extends FrameModel,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L> & {
			readonly props: Props & { readonly search: Search }
		},
	>(
		$: U,
		{ patch }: { readonly patch: TimeSearchPatch },
	) => $.run(options.navigate(pickedSearch($.props.search, patch), $.props)),
	RejectedTimeRange: <
		Model extends FrameModel,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L>,
	>(
		$: U,
		{ maxRangeSeconds }: { readonly maxRangeSeconds: number },
	) =>
		$.run(
			ShowToast.make({
				type: "error",
				title: rejectedRangeTitle(maxRangeSeconds),
				description: "",
			}),
		),
})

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
				},
				onEmit: (event) =>
					event._tag === "PickedRange" ? onPick(event.patch) : onReject(event.maxRangeSeconds),
			}),
	})
}
