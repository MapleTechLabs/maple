// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { NativeSelect, nativeOption } from "@maple/views/kit/NativeSelect"
import { RefreshButton as KitRefreshButton } from "@maple/views/kit/RefreshButton"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { TIME_RANGES } from "../../lib/time"

// Local's page toolbar (Effect UI), as `page/kit/toolbar`: stats, refresh and time range.

/** The toolbar row; chain `.children(...)`. */
export const Toolbar = <M>(h: Html.H<M>, className?: string) =>
	HStack(h, {
		justify: "between",
		gap: "3",
		wrap: true,
		className: cn("border-b px-4 py-3", className),
	})

/** Right-hand cluster of stats and controls; chain `.children(...)`. */
export const ToolbarStats = <M>(h: Html.H<M>, className?: string) => HStack(h, { gap: "4", className })

/** One count in the toolbar: a number (or text) and its label. */
export const ToolbarStat = <M>(
	h: Html.H<M>,
	options: Readonly<{
		value: number | string
		label: string
		hasDot?: boolean
		isDanger?: boolean
		tone?: Tone
	}>,
) =>
	HStack(h, {
		as: "span",
		gap: "1.5",
		className: cn(typographyClass({ size: "sm" }), "whitespace-nowrap"),
	}).children(
		options.hasDot === true && StatusDot(h, { tone: "ok" }),
		Typography(h, {
			weight: "medium",
			numeric: true,
			className: cn(
				options.tone && TONE_TEXT[options.tone],
				options.isDanger === true &&
					typeof options.value === "number" &&
					options.value > 0 &&
					TONE_TEXT.crit,
			),
		}).children(typeof options.value === "number" ? formatNumber(options.value) : options.value),
		Typography(h, { tone: "muted" }).children(options.label),
	)

/** The "New data" pill once the server took telemetry after the list loaded, then the reload button. */
export const RefreshButton = <M>(
	h: Html.H<M>,
	options: Readonly<{ isSpinning: boolean; hasNewData: boolean; onRefresh: M; className?: string }>,
) =>
	HStack(h, { as: "span", gap: "1", className: options.className }).children(
		options.hasNewData &&
			h.button
				.attrs({
					type: "button",
					class: "inline-flex items-center gap-1.5 rounded-full border border-primary-a3 bg-primary-a2 px-2 py-0.5 text-xs font-medium whitespace-nowrap text-primary hover:bg-primary-a3 active:bg-primary-a3",
				})
				.on("click", options.onRefresh)
				.children(StatusDot(h, { tone: "live" }), "New data"),
		KitRefreshButton(h, {
			onRefresh: options.onRefresh,
			isPending: options.isSpinning,
			isIconOnly: true,
			variant: "ghost",
			label: "Reload",
		}),
	)

/** A time range select bound to Local's presets. */
export const TimeRangeSelect = <M>(h: Html.H<M>, value: string, onChange: (next: string) => M) =>
	HStack(h, { gap: "1.5" }).children(
		Icon(h, "ClockIcon", { className: "size-3.5 text-muted-foreground" }).attr("stroke-width", "2"),
		NativeSelect(
			h,
			{ size: "sm", defaultValue: value },
			Arr.map(TIME_RANGES, (range) => nativeOption(range.key, presetLabel(range.key))),
		)
			.attr("aria-label", "Time range")
			.on("change", ({ value: next }) => onChange(next)),
	)

/** The toolbar's search box, at the toolbar's control size. */
export const ToolbarSearch = <M>(
	h: Html.H<M>,
	options: Readonly<{
		id: string
		value: string
		placeholder: string
		onInput: (value: string) => M
		onClear: M
		className?: string
	}>,
) =>
	SearchInput(h, {
		id: options.id,
		size: "default",
		value: options.value,
		placeholder: options.placeholder,
		onInput: options.onInput,
		onClear: options.onClear,
		className: cn("max-w-sm", options.className),
	})
