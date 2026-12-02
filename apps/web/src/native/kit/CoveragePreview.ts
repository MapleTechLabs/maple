// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { ShiftTimeline } from "@maple/views/kit/ShiftTimeline"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Schema, String as Str } from "effect"
import {
	gapBarId,
	previewRows,
	type CoveragePreviewOptions as FoldkitOptions,
	type PreviewNote,
	type RangeDays,
} from "../../page/alerts/shared/coverage-preview"
import { formatShiftEdge } from "../../page/alerts/shared/oncall-schedules"
import { gapRangeText, gapSummary, isUncovered } from "../../page/alerts/shared/schedule-coverage"

// The coverage timeline (Effect UI), as `page/alerts/shared/coverage-preview`: a lane per layer, the
// final lane with its "No one" gaps, the range and week controls, and the gap summary that links them.

export type CoveragePreviewOptions<M> = Omit<FoldkitOptions<M>, "placeholder"> &
	Readonly<{
		/** Drawn in place of the summary and timeline while their data loads; the header stays. */
		placeholder?: View.Content<M> | undefined
	}>

/** A gap's bar takes focus, which scrolls it into view. */
export const FocusCoverageGap = Command.make(
	"FocusCoverageGap",
	{ args: { scope: Schema.String, index: Schema.Number } },
	({ scope, index }) =>
		Effect.sync(() => {
			document.getElementById(gapBarId(scope, index))?.focus()
			return Component.noop
		}),
)

const RANGE_OPTIONS: ReadonlyArray<Readonly<{ value: RangeDays; label: string }>> = [
	{ value: "7", label: "1 week" },
	{ value: "14", label: "2 weeks" },
	{ value: "28", label: "4 weeks" },
]

/** The summary links this many gaps in a narrow preview and in a wide one; the rest are on the timeline. */
const NARROW_GAP_LINKS = 3
const WIDE_GAP_LINKS = 6

/** "10 Nov to 23 Nov": the first and last day shown. */
const periodLabel = (fromMs: number, toMs: number, timeZone: string): string => {
	const day = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" })
	return `${day.format(fromMs)} to ${day.format(toMs - 1)}`
}

const SummaryLine = <M>(
	h: Html.H<M>,
	iconName: "CircleCheckIcon" | "AlertWarningIcon" | "ClockIcon",
	iconClass: string,
	text: string,
) =>
	HStack(h, { gap: "1.5", align: "start" }).children(
		h.span
			.attrs({ "aria-hidden": "true", class: `mt-0.5 shrink-0 ${iconClass}` })
			.children(Icon(h, iconName)),
		Typography(h, { size: "sm", weight: "medium", as: "p" }).attr("aria-live", "polite").children(text),
	)

const GapLinks = <M>(h: Html.H<M>, options: CoveragePreviewOptions<M>) => {
	const count = options.gaps.length
	const more = (shown: number, className: string) =>
		count > shown &&
		Typography(h, { size: "xs", tone: "muted", className })
			.key(`more-${shown}`)
			.children(`and ${count - shown} more on the timeline`)
	return HStack(h, { gap: "1", wrap: true }).children(
		Arr.map(Arr.take(options.gaps, WIDE_GAP_LINKS), (gap, index) =>
			Button(
				h,
				{
					size: "xs",
					variant: "outline",
					// A narrow preview (a phone) links fewer gaps.
					className: index < NARROW_GAP_LINKS ? undefined : "hidden @min-[30rem]:inline-flex",
				},
				[Str.capitalize(gapRangeText(gap, options.timeZone, options.toMs))],
			)
				.key(`gap-link-${gap.startMs}`)
				.on("click", options.onFocusGap(index)),
		),
		more(NARROW_GAP_LINKS, "@min-[30rem]:hidden"),
		more(WIDE_GAP_LINKS, "hidden @min-[30rem]:inline"),
	)
}

const GapSummary = <M>(h: Html.H<M>, options: CoveragePreviewOptions<M>) => {
	const scope = {
		timeZone: options.timeZone,
		checkedFromMs: Math.max(options.fromMs, options.nowMs),
		checkedToMs: options.toMs,
	}
	const summary = gapSummary(options.gaps, scope)
	const alarm = () => SummaryLine(h, "AlertWarningIcon", "text-severity-error", summary)
	return VStack(h, { gap: "1.5" })
		.attr("data-slot", "coverage-summary")
		.children(
			// A range that has wholly passed has nothing left to check.
			options.toMs <= options.nowMs
				? SummaryLine(
						h,
						"ClockIcon",
						"text-muted-foreground",
						"Past shifts. Gaps are only checked from now.",
					)
				: options.gaps.length === 0
					? SummaryLine(h, "CircleCheckIcon", "text-severity-info", summary)
					: // One gap that is the whole range needs no link to find it.
						isUncovered(options.gaps, scope)
						? alarm()
						: [alarm(), GapLinks(h, options)],
		)
}

const NoteView = <M>(h: Html.H<M>, note: PreviewNote<M>) =>
	HStack(h, { gap: "1.5", align: "start" })
		.key(note.text)
		.children(
			h.span
				.attrs({
					"aria-hidden": "true",
					class: `mt-0.5 shrink-0 ${note.tone === "warn" ? "text-severity-warn" : "text-muted-foreground"}`,
				})
				.children(
					Icon(h, note.tone === "warn" ? "CircleWarningIcon" : "CircleInfoIcon", { size: 14 }),
				),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				note.text,
				note.action !== undefined && " ",
				note.action !== undefined &&
					TextLinkButton(h, { isDisabled: note.action.isDisabled ?? false })
						.on("click", note.action.onClick)
						.children(note.action.label),
			),
		)

const Controls = <M>(h: Html.H<M>, options: CoveragePreviewOptions<M>) =>
	// The range switch takes its own row in a narrow preview; the week steps never split.
	VStack(h, { gap: "2", className: "@min-[30rem]:flex-row @min-[30rem]:items-center" }).children(
		SegmentedSelect(h, {
			options: RANGE_OPTIONS,
			value: options.rangeDays,
			onChange: options.onRange,
			size: "xs",
			ariaLabel: "Range",
			className: "w-fit",
		}),
		HStack(h, { gap: "1", className: "shrink-0" }).children(
			IconButton(h, { label: "Previous week", isDisabled: options.isPreviousDisabled ?? false }, [
				Icon(h, "ChevronLeftIcon"),
			]).on("click", options.onPrevious),
			Button(h, { size: "sm", variant: "outline", isDisabled: options.weekOffset === 0 }, ["Today"]).on(
				"click",
				options.onToday,
			),
			IconButton(h, { label: "Next week" }, [Icon(h, "ChevronRightIcon")]).on("click", options.onNext),
		),
	)

const Timeline = <M>(h: Html.H<M>, options: CoveragePreviewOptions<M>) =>
	ShiftTimeline(h, {
		fromMs: options.fromMs,
		toMs: options.toMs,
		timeZone: options.timeZone,
		nowMs: options.nowMs,
		zoneLabel: options.timeZone,
		rows: previewRows({ ...options, placeholder: undefined }),
		ariaLabel: options.title,
		nowLabel: `Now, ${formatShiftEdge(options.nowMs, options.timeZone)}`,
		legend: [
			{ tone: "primary", label: "On call" },
			{ tone: "info", label: "Override" },
			{ tone: "neutral", label: "Layer shift" },
			{ tone: "gap", label: "No one" },
		],
	})

export const CoveragePreview = <M>(h: Html.H<M>, options: CoveragePreviewOptions<M>) =>
	// A container: the controls and gap links lay out by the preview's width, not the screen's.
	h.section.attrs({ class: "@container min-w-0 space-y-3", "data-slot": "coverage-preview" }).children(
		HStack(h, { gap: "2", justify: "between", align: "start", wrap: true }).children(
			// A set basis, not the title's own width: a long name truncates beside the controls
			// while there is room for a readable one, and takes its own row when there is not.
			VStack(h, { gap: "0", shrink: true, className: "grow basis-48" }).children(
				Heading(h, { level: 2, variant: "section", className: "truncate" })
					.attr("title", options.title)
					.children(options.title),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					periodLabel(options.fromMs, options.toMs, options.timeZone),
				),
			),
			Controls(h, options),
		),
		options.note !== undefined &&
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(options.note),
		Arr.map(options.notes ?? [], (note) => NoteView(h, note)),
		options.placeholder === undefined
			? [GapSummary(h, options), Timeline(h, options)]
			: options.placeholder,
	)
