import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { formatTimeRangeInTimezone } from "@maple/ui/lib/timezone-format"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { type PresetValue, searchPreset, type TimeSearch } from "./time-controls"

// The header's time cluster (Effect UI), as `page/kit/time-controls`: the picker trigger, the reset
// for a custom range, and Reload.

export type TimeControlsOptions<M, R = never> = Readonly<{
	search: TimeSearch
	defaultPreset: PresetValue
	/** The effective window, shown for an absolute range. */
	window: Readonly<{ startTime: string; endTime: string }> | null
	/** The picker (`TimeRangePicker`) with its trigger showing `label`. */
	trigger: (label: string) => View.Content<M, R>
	onReset: M
	onReload: M
	isReloading: boolean
	/** Replaces the plain Reload button (a refresh control with a cadence). */
	reloadControls?: View.Content<M, R> | undefined
	/** Drops Reload while the page's failure card offers Try again, so there is one retry. */
	isReloadHidden?: boolean | undefined
	/** IANA time zone for absolute range labels; defaults to the browser time zone when omitted. */
	timeZone: string | undefined
}>

export const TimeControls = <M, R = never>(h: Html.H<M>, options: TimeControlsOptions<M, R>) => {
	const preset = searchPreset(options.search, options.defaultPreset)
	const startTime = options.search.startTime ?? options.window?.startTime
	const endTime = options.search.endTime ?? options.window?.endTime
	const hasCustomRange = preset === undefined && startTime !== undefined
	const label =
		preset !== undefined
			? presetLabel(preset)
			: formatTimeRangeInTimezone(startTime ?? "", endTime ?? "", { timeZone: options.timeZone })
	return h.div.class("flex flex-wrap items-center gap-2").children(
		h.div.class("flex items-center").children(
			options.trigger(label),
			hasCustomRange &&
				Button(h, { variant: "outline", size: "sm", className: "-ml-px size-7 p-0" }, [
					Icon(h, "XmarkIcon"),
				])
					.attr("aria-label", "Reset to default time range")
					.on("click", options.onReset),
		),
		options.isReloadHidden !== true &&
			(options.reloadControls ??
				RefreshButton(h, {
					onRefresh: options.onReload,
					isPending: options.isReloading,
					label: "Reload",
				})),
	)
}
