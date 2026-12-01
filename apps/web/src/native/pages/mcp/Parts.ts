// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every MCP page draws around its body: the time controls, the loading block, the charts gate. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../../data/time-range"
import { PRESET_VALUES } from "../../../page/kit/time-range-picker"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, type TimeSearchPatch } from "../../kit/TimeRangePicker"
import { DEFAULT_MCP_PRESET, type Search } from "./shared"

export type TimeActionsOptions<M> = Readonly<{
	search: Search
	window: TimeWindow | null
	isReloading: boolean
	onReset: M
	onReload: M
	onPicked: (patch: TimeSearchPatch) => M
	onRejected: M
}>

/** The header's right side: the picker, the reset for a custom range, and Reload. */
export const TimeActions = <M>(h: Html.H<M>, options: TimeActionsOptions<M>) =>
	HStack(h, { gap: "2", wrap: true }).children(
		TimeControls(h, {
			search: options.search,
			defaultPreset: DEFAULT_MCP_PRESET,
			window: options.window,
			onReset: options.onReset,
			onReload: options.onReload,
			isReloading: options.isReloading,
			trigger: (label) =>
				TimeRangePicker(h, {
					props: {
						id: "mcp-time-range-picker",
						label,
						selectedPreset:
							options.search.timePreset ??
							(options.search.startTime === undefined ? DEFAULT_MCP_PRESET : undefined),
						presets: PRESET_VALUES,
					},
					onEmit: {
						PickedRange: ({ patch }) => options.onPicked(patch),
						RejectedRange: () => options.onRejected,
					},
				}),
		}),
	)

/** The page while its read or its charts are out. */
export const PageLoading = <M>(h: Html.H<M>) =>
	VStack(h, { gap: "5", className: "p-6" }).children(
		Skeleton(h, { className: "h-8 max-w-2xl" }),
		Skeleton(h, { className: "h-56" }),
		Skeleton(h, { className: "h-80" }),
	)

/** A read's result as the Foldkit hub's `AsyncData` read it: none yet, failed, or its value. */
export const matchRead = <A, B>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: ({ value }) => cases.onData(value),
	})

/** The charts are a lazy chunk; until it and the theme land, the page shows its skeleton. */
export const ChartsReady = <M>(
	h: Html.H<M>,
	chartRuntime: AsyncResult.AsyncResult<unknown, LoadFailure>,
	themeColors: AsyncResult.AsyncResult<ThemeColors>,
	body: (theme: ThemeColors) => View.Content<M>,
): View.Content<M> =>
	AsyncResult.isFailure(chartRuntime)
		? matchRead(chartRuntime, {
				onEmpty: () => PageLoading(h),
				onData: () => PageLoading(h),
				onFailure: (failure) =>
					h.div
						.class("p-4")
						.children(ErrorState(h, { failure, title: "Couldn't load the charts" })),
			})
		: AsyncResult.isSuccess(chartRuntime) && AsyncResult.isSuccess(themeColors)
			? body(themeColors.value)
			: PageLoading(h)
