// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The live chart card: the condition, the replay's breaches, the dry run, the range, and the edit's impact. */
import {
	breachStatsFromPreview,
	type BreachStats,
	formatBreachDuration,
} from "@maple/web-data/alerts/breach-stats"
import {
	displaySignalType,
	formatSignalValue,
	isFilledNumber,
	isRangeComparator,
} from "@maple/web-data/alerts/form-utils"
import {
	countSkippedWindows,
	draftThresholds,
	focusPreviewOnClosestGroups,
} from "@maple/web-data/alerts/preview-insights"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Card } from "@maple/views/kit/Card"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { conditionSubject, groupBySummary, previewIdentityKey } from "./derive"
import type { RuleForm } from "./form"
import type { DryRun } from "./form"
import { PRESET_VALUES } from "../../../kit/time-controls"
import { AlertStatusBadge } from "../../../kit/AlertMarks"
import { RuleChart } from "../../../kit/RuleChart"
import { TimeRangePicker, TimeRangePickerEvents } from "../../../kit/TimeRangePicker"
import { RuleEditorMessage as Msg } from "./messages"
import { EditImpact } from "./view-impact"
import { draftPreviewOf, type EditorView, type H, hasPreviewPayload } from "./view-state"

// The verdict is the point of the chart: a phone gives it its own line under the title, and from
// `sm` it sits beside the title as before.
const verdictClass = (tone: string): string =>
	typographyClass({ size: "xs", className: cn("basis-full sm:basis-auto", tone) })

const BreachPill = (h: H, stats: BreachStats) => {
	if (stats.bucketCount === 0) return null
	if (stats.breachCount === 0)
		return HStack(h, {
			gap: "1",
			inline: true,
			as: "span",
			className: verdictClass("text-severity-info"),
		}).children(Icon(h, "CheckIcon", { size: 12 }), "No breaches in this window")
	return HStack(h, {
		gap: "1",
		inline: true,
		as: "span",
		className: verdictClass("text-severity-error"),
	}).children(
		Icon(h, "FireIcon", { size: 12 }),
		"Would have fired",
		" ",
		Typography(h, { weight: "semibold", numeric: true }).children(String(stats.breachCount), "×"),
		...(stats.longestRunMs === null
			? []
			: [
					" ",
					"· longest",
					" ",
					Typography(h, { weight: "semibold", numeric: true }).children(
						formatBreachDuration(stats.longestRunMs),
					),
				]),
	)
}

const DryRunBadge = (h: H, dryRun: DryRun, form: RuleForm) => {
	if (dryRun.status === "skipped")
		return Typography(h, { size: "xs", tone: "muted" }).children("Skipped · insufficient samples")
	const isBreached = dryRun.status === "breached"
	return HStack(h, { gap: "2" }).children(
		h.span
			.class(
				cn(
					typographyClass({ size: "sm", weight: "semibold", numeric: true }),
					isBreached ? "text-severity-error" : "text-severity-info",
				),
			)
			.children(formatSignalValue(displaySignalType(form), dryRun.value)),
		AlertStatusBadge(h, isBreached ? "firing" : "ok", {
			label: isBreached ? "Would trigger" : "Within threshold",
		}),
	)
}

const Header = (h: H, v: EditorView, form: RuleForm) => {
	const stats = breachStatsFromPreview(draftPreviewOf(v, form).preview)
	const summary = groupBySummary(form)
	const model = v.model
	const dryRun =
		model.dryRun !== null && model.dryRun.key === previewIdentityKey(form) ? model.dryRun : null
	return HStack(h, {
		gap: "2",
		align: "center",
		justify: "between",
		wrap: true,
		className: "px-4 pt-3 pb-2",
	}).children(
		HStack(h, { gap: "2", shrink: true, wrap: true }).children(
			Badge(h, { variant: "outline", className: typographyClass({ size: "xs", mono: true }) }).children(
				conditionSubject(form),
			),
			summary !== null &&
				h.span
					.class("hidden max-w-90 truncate text-muted-foreground text-xs md:inline")
					.children("per ", summary),
			BreachPill(h, stats),
		),
		HStack(h, { gap: "2", className: "shrink-0" }).children(
			dryRun !== null && DryRunBadge(h, dryRun, form),
			TimeRangePicker(h, {
				props: {
					id: "alert-rule-preview-range",
					label: presetLabel(model.previewPreset),
					selectedPreset: model.previewPreset,
					presets: PRESET_VALUES,
					timeZone: v.props.context.timeZone,
					hasHotkey: false,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						// A custom range is not kept: only a preset sets the preview's lookback.
						PickedRange: ({ patch }) =>
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(patch.timePreset), (timePreset) =>
									Msg.PickedPreviewPreset({ preset: timePreset }),
								),
							),
						RejectedRange: () => undefined,
					}),
			}),
			Button(h, { variant: "outline", size: "sm", isLoading: model.test?.kind === "dryRun" }, [
				Icon(h, "EyeIcon", { size: 14 }),
				"Dry run",
			]).on("click", Msg.ClickedDryRun()),
		),
	)
}

/** The threshold (both bounds of a range) is a number; blank is missing, where `Number("")` is 0. */
const hasThreshold = (form: RuleForm): boolean =>
	isFilledNumber(form.threshold) &&
	(!isRangeComparator(form.comparator) || isFilledNumber(form.thresholdUpper))

/** Windows the evaluator would skip can never fire. */
const SkippedWarning = (h: H, v: EditorView, form: RuleForm) => {
	const preview = AsyncResult.isSuccess(v.queries.preview) ? v.queries.preview.value : null
	const skipped = countSkippedWindows(preview)
	if (skipped.skipped === 0) return null
	const share = Num.divideUnsafe(skipped.skipped, Num.ReducerMax.combine(skipped.total, 1))
	const reasons = Arr.filter(
		[
			skipped.byReason.below_min_samples > 0
				? `${skipped.byReason.below_min_samples} under ${form.minimumSampleCount} samples`
				: null,
			skipped.byReason.no_data > 0 ? `${skipped.byReason.no_data} with no data` : null,
			skipped.byReason.no_value > 0 ? `${skipped.byReason.no_value} with no value` : null,
		],
		(reason): reason is string => reason !== null,
	)
	const advice =
		skipped.byReason.below_min_samples >= skipped.byReason.no_data
			? "Lower Min samples so they count."
			: form.alertOnNoData
				? null
				: "Turn on alerting when there is no data to count them."
	return h.div
		.class(
			cn(
				"flex items-start gap-2 text-xs",
				share >= 0.25 ? "text-severity-warn" : "text-muted-foreground",
			),
		)
		.children(
			Icon(h, "CircleWarningIcon", { size: 14, className: "mt-px shrink-0" }),
			h.span.children(
				String(skipped.skipped),
				" of ",
				String(skipped.total),
				" windows would be skipped (",
				Arr.join(reasons, ", "),
				"), and a skipped window can't fire.",
				...(advice === null ? [] : [` ${advice}`]),
			),
		)
}

const ChartBody = (h: H, v: EditorView, form: RuleForm) => {
	const preview = draftPreviewOf(v, form)
	const thresholds = draftThresholds(form)
	const focused = focusPreviewOnClosestGroups(preview.preview)
	const isChartReady =
		AsyncResult.isSuccess(v.queries.themeColors) && AsyncResult.isSuccess(v.queries.chartRuntime)
	const range = Str.toLowerCase(presetLabel(v.model.previewPreset))
	// No request to wait for: the rule has nothing previewable yet (no query, or a blank threshold).
	const isIdle = !hasPreviewPayload(v, form)
	return h.div.class("space-y-2 px-4 pt-3 pb-4").children(
		RuleChart(h, {
			chartId: "alert-rule-editor-chart",
			model: v.model.chart,
			onMessage: (message) => Msg.GotChartMessage({ message }),
			colors: AsyncResult.isSuccess(v.queries.themeColors) ? v.queries.themeColors.value : {},
			timeZone: v.props.context.timeZone,
			preview: focused.preview,
			showWouldFire: true,
			threshold: thresholds.threshold,
			thresholdUpper: thresholds.upper,
			criticalThreshold: thresholds.critical,
			comparator: form.comparator,
			signalType: displaySignalType(form),
			window: v.windowMs,
			// With nothing to draw the text states need no chart runtime, so they never flash "Loading".
			isLoading: preview.isLoading || (!isChartReady && preview.preview !== null),
			loadingText: `Loading the ${range}…`,
			emptyText: isIdle
				? {
						title: hasThreshold(form)
							? `Pick a signal to preview it against the ${range}`
							: `Enter a number for the threshold to preview it against the ${range}`,
					}
				: {
						title: `No data for this signal in the ${range}`,
						hint: "Pick another signal or widen the range",
					},
			error: preview.error,
		}),
		focused.hiddenGroupCount > 0 &&
			Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
				"Showing the ",
				String(focused.shownGroups.length),
				" groups closest to the threshold ·",
				" ",
				String(focused.hiddenGroupCount),
				" more",
			),
		SkippedWarning(h, v, form),
	)
}

/** The chart card; the comparison block joins it while editing with unsaved changes. */
export const LiveChartHero = (h: H, v: EditorView, evaluated: RuleForm) =>
	Card(h, "gap-0 overflow-hidden p-0").children(
		Header(h, v, evaluated),
		EditImpact(h, v),
		ChartBody(h, v, evaluated),
	)
