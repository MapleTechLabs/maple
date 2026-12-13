// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { abs } from "@maple/math"
import type { AlertComparator, AlertSignalType } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import {
	type ResolvedSource,
	SIGNAL_SOURCE_LABEL,
	type SignalSource,
} from "@maple/web-data/alerts/chart-series"
import { formatSignalValue } from "@maple/web-data/alerts/form-utils"
import { Badge } from "@maple/views/kit/Display"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, String as Str } from "effect"

// What the rule chart says under its plot (Effect UI), as `page/alerts/shared/rule-chart`: the
// threshold caption, which source it shows, and what its shaded bands mean.

export type RuleChartNotesInputs = Readonly<{
	hasSignal: boolean
	fellBack: boolean
	hasGhost: boolean
	source: ResolvedSource
	otherSource: SignalSource
	divergence: number | null
	threshold: number
	thresholdUpper: number | null
	criticalThreshold: number | null
	comparator: AlertComparator
	signalType: AlertSignalType
	error: string | null
	showWouldFire: boolean
	hasHeld: boolean
	hasNoData: boolean
	truncatedTo: string | null
	clampedToPreview: boolean
	formatTime: (value: number, mode: "tick" | "tooltip") => string
}>

const dash = <M>(h: Html.H<M>, colour: string) =>
	h.span.attrs({
		"aria-hidden": "true",
		class: cn("inline-block h-0 w-4 shrink-0 border-t-[1.5px] border-dashed", colour),
	})

const value = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { tone: "foreground", weight: "medium", mono: true }).children(text)

const ThresholdCaption = <M>(h: Html.H<M>, inputs: RuleChartNotesInputs) => {
	const { criticalThreshold, thresholdUpper, signalType } = inputs
	const breachBelow = inputs.comparator === "lt" || inputs.comparator === "lte"
	const hasCritical = criticalThreshold != null
	return HStack(h, {
		align: "center",
		wrap: true,
		className: "gap-x-4 gap-y-1 text-2xs text-muted-foreground",
	}).children(
		HStack(h, { gap: "2", as: "span" }).children(
			dash(h, hasCritical ? "border-severity-warn" : "border-severity-error"),
			h.span.children(
				hasCritical && "Warning ",
				thresholdUpper != null
					? "Threshold range "
					: breachBelow
						? hasCritical
							? "below "
							: "Breach below "
						: hasCritical
							? "above "
							: "Breach above ",
				Typography(h, { tone: "foreground", weight: "medium", mono: true }).children(
					formatSignalValue(signalType, inputs.threshold),
					thresholdUpper != null && ` – ${formatSignalValue(signalType, thresholdUpper)}`,
				),
			),
		),
		hasCritical &&
			HStack(h, { gap: "2", as: "span" }).children(
				dash(h, "border-severity-error"),
				h.span.children(
					"Critical ",
					breachBelow ? "below " : "above ",
					value(h, formatSignalValue(signalType, criticalThreshold)),
				),
			),
	)
}

const FellBackNote = <M>(h: Html.H<M>, inputs: RuleChartNotesInputs) =>
	HStack(h, {
		gap: "2.5",
		align: "start",
		className: "border-l-2 border-severity-warn py-0.5 pl-2.5",
	}).children(
		h.div.class("space-y-0.5").children(
			Typography(h, { size: "xs", tone: "foreground", as: "p" }).children(
				"Showing",
				" ",
				Typography(h, { weight: "medium" }).children(
					inputs.source === "none" ? "" : SIGNAL_SOURCE_LABEL[inputs.source],
				),
				". ",
				Str.capitalize(SIGNAL_SOURCE_LABEL[inputs.otherSource]),
				" has no points in this window.",
			),
			inputs.error != null &&
				Typography(h, {
					size: "2xs",
					tone: "muted",
					as: "p",
					className: "line-clamp-2",
				}).children(inputs.error),
		),
	)

const GhostNote = <M>(h: Html.H<M>, inputs: RuleChartNotesInputs) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: typographyClass({ size: "2xs", tone: "muted" }),
	}).children(
		HStack(h, { gap: "1.5", as: "span" }).children(
			dash(h, "border-muted-foreground"),
			SIGNAL_SOURCE_LABEL[inputs.otherSource],
		),
		inputs.divergence != null &&
			inputs.divergence > Num.multiply(abs(inputs.threshold), 0.05) &&
			Badge(h, { variant: "warn", size: "xs" }).children(
				"Sources differ by up to ",
				formatSignalValue(inputs.signalType, inputs.divergence),
			),
	)

const note = <M>(h: Html.H<M>, ...text: ReadonlyArray<string>) =>
	Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(text)

/** The notes under the plot, as siblings of the chart. */
export const RuleChartNotes = <M>(h: Html.H<M>, inputs: RuleChartNotesInputs) => [
	inputs.hasSignal && ThresholdCaption(h, inputs),
	inputs.hasSignal && inputs.fellBack && FellBackNote(h, inputs),
	inputs.hasSignal && inputs.hasGhost && GhostNote(h, inputs),
	inputs.showWouldFire &&
		note(h, "Shaded: rule would have fired (approximate: the live scheduler checks a sliding window)."),
	inputs.hasSignal && inputs.hasHeld && note(h, "Grey tail: incident held, waiting on data."),
	inputs.hasSignal &&
		inputs.source === "preview" &&
		inputs.hasNoData &&
		note(h, "Hatched: no data received in these windows."),
	inputs.truncatedTo !== null &&
		note(
			h,
			inputs.clampedToPreview ? "Axis starts at " : "Query series starts at ",
			inputs.formatTime(toEpochMs(inputs.truncatedTo), "tooltip"),
			". The range needs more windows than one preview replays: widen the rule's window or shorten the range.",
		),
]
