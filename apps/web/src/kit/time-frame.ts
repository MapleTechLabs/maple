/** Shared Effect UI time-frame state, message fields, reload spinner and update handlers for windowed pages. */
import { Command, type Component } from "effect/ui"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Number as Num, Effect, Schema } from "effect"
import { type Navigate, ShowToast } from "../app-requests"
import type { PresetValue, TimeSearch } from "./time-controls"
import { rejectedRangeTitle, TimeSearchPatch } from "./TimeRangePicker"

/** The Model fields a framed page keeps: Reload's count and its spinner. */
export const FrameFields = { refreshVersion: Schema.Number, isReloading: Schema.Boolean }
export const initFrame = () => ({ refreshVersion: 0, isReloading: false })

export interface FrameModel {
	readonly refreshVersion: number
	readonly isReloading: boolean
}

/** The five message variants every framed page handles (with a toast on rejected range). */
export const FrameMessageFields = {
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
} as const

/** The five message variants for framed pages that silently drop an out-of-range pick. */
export const QuietFrameMessageFields = {
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: {},
} as const

export interface FrameMessageConstructors<M> {
	readonly ClickedResetTimeRange: () => M
	readonly ClickedReload: () => M
	readonly PickedTimeRange: (args: { readonly patch: TimeSearchPatch }) => M
	readonly RejectedTimeRange: (args: { readonly maxRangeSeconds: number }) => M
}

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

interface BaseFrameHandlersOptions<
	Msg,
	ReloadCmds extends ReadonlyArray<Command.Command<Msg | Component.Noop, unknown>>,
	SpinCmd extends Command.Command<Msg | Component.Noop, unknown>,
	Props extends { readonly search: TimeSearch },
	Search extends Props["search"],
	ModelPatch extends Readonly<Record<string, unknown>>,
> {
	readonly props?: { readonly Type: Props }
	readonly message: { readonly Type: Msg }
	readonly defaultPreset: PresetValue
	readonly navigate: (search: Search, props: Props) => Command.Command<Component.Noop, Navigate>
	readonly reload?: (props: Props) => ReloadCmds
	readonly completeSpin: (version: number) => SpinCmd
	readonly onRangeModel?: ModelPatch
}

const coreFrameHandlers = <
	Msg,
	const ReloadCmds extends ReadonlyArray<Command.Command<Msg | Component.Noop, unknown>> = readonly [],
	SpinCmd extends Command.Command<Msg | Component.Noop, unknown> = never,
	Props extends { readonly search: TimeSearch } = { readonly search: TimeSearch },
	Search extends Props["search"] = Props["search"],
	ModelPatch extends Readonly<Record<string, unknown>> = Record<never, never>,
>(
	options: BaseFrameHandlersOptions<Msg, ReloadCmds, SpinCmd, Props, Search, ModelPatch>,
) => ({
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
		const next = $.set({ ...$.model, refreshVersion, isReloading: true })
		return options.reload === undefined
			? next.run(options.completeSpin(refreshVersion))
			: next.run(...options.reload($.props), options.completeSpin(refreshVersion))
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
		Model extends FrameModel & ModelPatch,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L> & {
			readonly model: Model
			readonly props: Props & { readonly search: Search }
		},
	>(
		$: U,
	) => {
		const command = options.navigate(resetSearch($.props.search, options.defaultPreset), $.props)
		return options.onRangeModel === undefined
			? $.run(command)
			: $.set({ ...$.model, ...options.onRangeModel }).run(command)
	},
	PickedTimeRange: <
		Model extends FrameModel & ModelPatch,
		Events,
		L,
		U extends Component.Step<Model, Msg, Events, never, L> & {
			readonly model: Model
			readonly props: Props & { readonly search: Search }
		},
	>(
		$: U,
		{ patch }: { readonly patch: TimeSearchPatch },
	) => {
		const command = options.navigate(pickedSearch($.props.search, patch), $.props)
		return options.onRangeModel === undefined
			? $.run(command)
			: $.set({ ...$.model, ...options.onRangeModel }).run(command)
	},
})

/** The five standard update handlers shared by framed pages (toasts on rejected time range). */
export const frameHandlers = <
	Msg,
	const ReloadCmds extends ReadonlyArray<Command.Command<Msg | Component.Noop, unknown>> = readonly [],
	SpinCmd extends Command.Command<Msg | Component.Noop, unknown> = never,
	Props extends { readonly search: TimeSearch } = { readonly search: TimeSearch },
	Search extends Props["search"] = Props["search"],
	ModelPatch extends Readonly<Record<string, unknown>> = Record<never, never>,
>(
	options: BaseFrameHandlersOptions<Msg, ReloadCmds, SpinCmd, Props, Search, ModelPatch>,
) => ({
	...coreFrameHandlers(options),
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

/** The five standard update handlers for framed pages that drop out-of-range picks without a toast. */
export const quietFrameHandlers = <
	Msg,
	const ReloadCmds extends ReadonlyArray<Command.Command<Msg | Component.Noop, unknown>> = readonly [],
	SpinCmd extends Command.Command<Msg | Component.Noop, unknown> = never,
	Props extends { readonly search: TimeSearch } = { readonly search: TimeSearch },
	Search extends Props["search"] = Props["search"],
	ModelPatch extends Readonly<Record<string, unknown>> = Record<never, never>,
>(
	options: BaseFrameHandlersOptions<Msg, ReloadCmds, SpinCmd, Props, Search, ModelPatch>,
) => ({
	...coreFrameHandlers(options),
	RejectedTimeRange: <Model extends FrameModel>($: { readonly model: Model }) => $.model,
})
