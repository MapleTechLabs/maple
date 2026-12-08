import { initialsFrom } from "@maple/ui/lib/initials"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { type TimelineBar, type TimelineRow } from "@maple/views/kit/shift-timeline.helpers"
import { formatShiftEdge } from "./oncall-schedules"
import { gapRangeText, type Interval } from "./schedule-coverage"

// The coverage timeline both the schedule editor (from the draft) and the detail page (from the
// server's shifts) draw: a lane per layer, the final lane with its "No one" gaps, and the controls.

export const RangeDays = Schema.Literals(["7", "14", "28"])

export type RangeDays = typeof RangeDays.Type

export const DEFAULT_RANGE_DAYS: RangeDays = "14"

/** The element id of a gap's bar, so its summary link can scroll to and focus it. */
export const gapBarId = (scope: string, index: number): string => `${scope}-gap-${index}`

export type PreviewShift = Readonly<{ userId: string; startMs: number; endMs: number; isOverride: boolean }>

export type PreviewLane = Readonly<{
	key: string
	label: string
	detail: string
	/** None while the layer cannot be drawn; `emptyText` says why. */
	shifts: Option.Option<ReadonlyArray<PreviewShift>>
	emptyText: string
}>

/**
 * A plain-language line over the timeline: `warn` changes what is covered, `info` only explains.
 * `action` is a link after the text ("Try again").
 */
export type PreviewNote<M = never> = Readonly<{
	tone: "info" | "warn"
	text: string
	action?: Readonly<{ label: string; onClick: M; isDisabled?: boolean }>
}>

/** The preview's data and messages, framework free. */
export type CoveragePreviewData<M> = Readonly<{
	/** Prefixes the gap bars' ids, unique on the page. */
	scope: string
	title: string
	timeZone: string
	fromMs: number
	toMs: number
	nowMs: number
	weekOffset: number
	rangeDays: RangeDays
	lanes: ReadonlyArray<PreviewLane>
	final: ReadonlyArray<PreviewShift>
	gaps: ReadonlyArray<Interval>
	nameOf: (userId: string) => string
	onPrevious: M
	onNext: M
	onToday: M
	onRange: (days: RangeDays) => M
	onFocusGap: (index: number) => M
	/** A draft has no past: its preview cannot step back from today. */
	isPreviousDisabled?: boolean
	/** A final shift's bar action (the detail page's "cover with an override"). */
	onFinalShift?: (shift: PreviewShift) => Option.Option<M>
	notes?: ReadonlyArray<PreviewNote<M>>
	/** A line under the header. The axis names the zone, so this does not. */
	note?: string | undefined
}>

const rangeText = (startMs: number, endMs: number, timeZone: string) =>
	`${formatShiftEdge(startMs, timeZone)} to ${formatShiftEdge(endMs, timeZone)}`

/** The lanes as timeline rows: the final row on top, then the layers top first, as they stack. */
export const previewRows = <M>(options: CoveragePreviewData<M>): ReadonlyArray<TimelineRow<M>> => {
	const shiftBar = (shift: PreviewShift, key: string, isFinal: boolean): TimelineBar<M> => {
		const name = options.nameOf(shift.userId)
		const bar: TimelineBar<M> = {
			key,
			startMs: shift.startMs,
			endMs: shift.endMs,
			label: name,
			shortLabel: initialsFrom(name),
			title: `${shift.isOverride ? "Override: " : ""}${name}, ${rangeText(shift.startMs, shift.endMs, options.timeZone)}`,
			tone: shift.isOverride ? "info" : isFinal ? "primary" : "neutral",
		}
		const click =
			isFinal && options.onFinalShift !== undefined ? options.onFinalShift(shift) : Option.none()
		return Option.match(click, { onNone: () => bar, onSome: (onClick) => ({ ...bar, onClick }) })
	}
	const gapBars = Arr.map(options.gaps, (gap, index): TimelineBar<M> => {
		const range = gapRangeText(gap, options.timeZone, options.toMs)
		return {
			key: `gap-${gap.startMs}`,
			id: gapBarId(options.scope, index),
			startMs: gap.startMs,
			endMs: gap.endMs,
			label: "No one",
			// An open gap reads "No one on call from Sat 21 Nov 08:00".
			title: Str.startsWith("from ")(range) ? `No one on call ${range}` : `No one on call, ${range}`,
			tone: "gap",
		}
	})
	return [
		{
			key: "final",
			label: "Final schedule",
			detail: "Who gets paged",
			bars: [
				...Arr.map(options.final, (shift, index) => shiftBar(shift, `final-${index}`, true)),
				...gapBars,
			],
			emptyText: "Nobody on call in this period",
		},
		...Arr.reverse(
			Arr.map(options.lanes, (lane): TimelineRow<M> => ({
				key: lane.key,
				label: lane.label,
				detail: lane.detail,
				// The final row above already carries every shift that pages; these stay out of the tab order.
				isTabStop: false,
				bars: Option.match(lane.shifts, {
					onNone: () => [],
					onSome: (shifts) =>
						Arr.map(shifts, (shift, at) => shiftBar(shift, `${lane.key}-${at}`, false)),
				}),
				emptyText: lane.emptyText,
			})),
		),
	]
}
