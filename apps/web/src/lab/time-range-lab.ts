// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/lab/time-range`: the header time range picker (Effect UI) over plain state, and a strip printing
 * the window and two fixed instants in the effective zone.
 */
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { resolveRelativeRangeToWarehouse } from "@maple/query-client"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Kbd } from "@maple/views/kit/Display"
import { Array as Arr, Schema, Option } from "effect"
import { DashboardPage } from "../kit/DashboardPage"
import { TimeRangePicker, TimeRangePickerEvents, TimeSearchPatch } from "../kit/TimeRangePicker"
import { PRESET_VALUES } from "../kit/time-controls"
import { formatUtcOffset } from "../kit/timezone-zones"

export const Range = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	presetValue: Schema.NullOr(Schema.String),
})
export type Range = typeof Range.Type

export const TimeRangeLabProps = Schema.Struct({
	/** The boot clock: presets resolve against it, and the zone's UTC offset is the one in force then. */
	nowMs: Schema.Number,
	selectedTimeZone: Schema.NullOr(Schema.String),
	effectiveTimeZone: Schema.String,
})
export type TimeRangeLabProps = typeof TimeRangeLabProps.Type

/** A preset resolved at `nowMs` in the zone, with the preset it came from. */
const rangeOf = (presetValue: string, nowMs: number, timeZone: string): Range | null => {
	const resolved = resolveRelativeRangeToWarehouse(presetValue, nowMs, timeZone)
	return resolved === null ? null : { ...resolved, presetValue }
}

/** A picked range: a preset resolved at the boot clock, or the custom bounds as picked. */
const rangeOfPatch = (patch: TimeSearchPatch, props: TimeRangeLabProps): Range | null =>
	patch.timePreset !== undefined
		? rangeOf(patch.timePreset, props.nowMs, props.effectiveTimeZone)
		: patch.startTime !== undefined && patch.endTime !== undefined
			? { startTime: patch.startTime, endTime: patch.endTime, presetValue: null }
			: null

/** The strip's rows: the window and two fixed instants in the effective zone. */
const rowsOf = (props: TimeRangeLabProps, range: Range | null) => {
	const zone = props.effectiveTimeZone
	const inZone = (value: string | undefined) =>
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(value), (value) =>
				formatTimestampInTimezone(value, { timeZone: zone }),
			),
		)
	return [
		{ label: "Preference", value: props.selectedTimeZone ?? "System" },
		{ label: "Effective zone", value: `${zone} (${formatUtcOffset(zone, props.nowMs)})` },
		{ label: "Preset", value: range?.presetValue ?? "—" },
		{ label: "Start (warehouse)", value: range?.startTime },
		{ label: "End (warehouse)", value: range?.endTime },
		{ label: "Start (in zone)", value: inZone(range?.startTime) },
		{ label: "End (in zone)", value: inZone(range?.endTime) },
		{ label: "2026-01-01 00:00:00Z", value: inZone("2026-01-01T00:00:00Z") },
		{ label: "2026-07-01 12:00:00Z", value: inZone("2026-07-01T12:00:00Z") },
	]
}

const Message = UiSchema.TaggedEnum({ PickedRange: { patch: TimeSearchPatch }, Noop: {} })

export const TimeRangeLab = Html.component({
	name: "TimeRangeLab",
	props: TimeRangeLabProps,
	model: Schema.Struct({ range: Schema.NullOr(Range) }),
	message: Message,
}).make({
	// The first preset: the last five minutes.
	init: ($) => ({ range: rangeOf("5m", $.props.nowMs, $.props.effectiveTimeZone) }),
	update: {
		PickedRange: ($, { patch }) => ({ range: rangeOfPatch(patch, $.props) }),
		Noop: ($) => $.model,
	},
	view: (h, model) => {
		const range = model.range
		const preset = range?.presetValue ?? undefined
		return DashboardPage(
			h,
			{
				actions: TimeRangePicker(h, {
					props: {
						id: "lab-time-range",
						label: preset === undefined ? "Time range" : presetLabel(preset),
						selectedPreset: preset,
						presets: PRESET_VALUES,
						timeZone: h.props.effectiveTimeZone,
						startTime: range?.startTime,
						endTime: range?.endTime,
					},
					onEmit: (event) =>
						TimeRangePickerEvents.match(event, {
							PickedRange: ({ patch }) => Message.PickedRange({ patch }),
							RejectedRange: () => Message.Noop(),
						}),
				}),
			},
			[
				h.div.class("mx-auto w-full max-w-2xl p-4").children(
					h.dl
						.class("divide-y divide-border-subtle rounded-lg border border-border-subtle")
						.children(
							...Arr.map(rowsOf(h.props, range), (row) =>
								h.div
									.key(row.label)
									.class("flex items-baseline justify-between gap-6 px-3 py-2")
									.children(
										h.dt.class("text-xs text-muted-foreground").children(row.label),
										h.dd
											.class("text-xs tabular-nums text-foreground-soft")
											.children(row.value ?? "—"),
									),
							),
						),
					h.p
						.class("mt-3 text-xs text-muted-foreground")
						.children(
							"Press ",
							Kbd(h).children("D"),
							" to open the picker. The timezone choice is stored in localStorage and applies app-wide.",
						),
				),
			],
		)
	},
})
