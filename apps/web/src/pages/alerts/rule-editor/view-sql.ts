// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The raw SQL rule: the SQL panel, the reducer, the sample warning, and the query time against the limit. */
import type { AlertQueryTiming } from "@maple/domain/http"
import { rawAlertPerformanceHints, rawAlertSampleCountWarning, rawSqlIssue } from "@maple/domain/raw-sql"
import { alertIntervalsFitting, alertQueryLimits } from "@maple/query-client/datetime"
import { TONE_FILL, TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { RAW_QUERY_REDUCER_LABELS } from "@maple/web-data/alerts/form-utils"
import { formatQuerySeconds } from "@maple/web-data/alerts/query-time"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Label } from "@maple/views/kit/Label"
import { SqlEditor } from "@maple/views/kit/SqlEditor"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Record as Rec } from "effect"
import type { RuleForm } from "./form"
import { formIntervalMinutes, intervalWindowIssue, shortestFittingInterval } from "./interval"
import { everyMinutes } from "../../../kit/alert-time"
import { MacroChipButton } from "../../../kit/QuietButtons"
import { SQL_MACRO_HINTS, SqlPanelHeader } from "../../../kit/SqlPanelHeader"
import { FormSelect } from "./form-select"
import { RuleEditorMessage as Msg } from "./messages"
import type { EditorView, H } from "./view-state"

export const REDUCER_SELECT_ID = "rule-raw-reducer"
export const SQL_TEXTAREA_ID = "alert-rule-sql"

const REDUCER_OPTIONS = Arr.map(Rec.toEntries(RAW_QUERY_REDUCER_LABELS), ([value, text]) => ({
	value,
	label: text,
}))

// The 1, 5 and 10 minute limits, marked on a meter as long as the longest one.
const METER_TICKS = Arr.map([1, 5, 10], (minutes) =>
	Num.multiply(alertQueryLimits(minutes).timeSeconds, 1000),
)

const meterNote = (form: RuleForm, timing: AlertQueryTiming, interval: number, limitMs: number): string => {
	const elapsed = timing.elapsedMs
	if (elapsed === null) {
		return timing.failure === "query_too_much_memory"
			? "Ran out of memory before it finished. Narrow it with the suggestions below."
			: `Did not finish within ${formatQuerySeconds(timing.probeLimitMs)}, too slow for any interval. Narrow it with the suggestions below.`
	}
	const shortest = shortestFittingInterval(form, timing)
	if (shortest !== null) {
		return elapsed > limitMs
			? `Too slow for ${interval}-minute checks, fits ${shortest}-minute checks.`
			: `Too close to the ${formatQuerySeconds(limitMs)} limit for ${interval}-minute checks, fits ${shortest}-minute checks.`
	}
	if (!Arr.some(timing.fitsIntervalMinutes, (fits) => fits <= interval)) {
		const canWiden = alertIntervalsFitting(elapsed).length > 0
		return elapsed > limitMs
			? `Too slow for any interval this window allows. ${canWiden ? "Widen the window or narrow the query." : "Narrow the query."}`
			: `Too close to the ${formatQuerySeconds(limitMs)} limit to run reliably. ${canWiden ? "Widen the window for a longer interval, or narrow the query." : "Narrow the query."}`
	}
	if (intervalWindowIssue(form) !== null)
		return "The picked interval is longer than the window. Pick a shorter one."
	return `Fits checks every ${everyMinutes(interval)}.`
}

const QueryTimeMeter = (h: H, form: RuleForm, timing: AlertQueryTiming) => {
	const interval = formIntervalMinutes(form)
	const limitMs = Num.multiply(alertQueryLimits(interval).timeSeconds, 1000)
	const elapsed = timing.elapsedMs
	const tone: Tone =
		elapsed === null || elapsed > limitMs ? "crit" : elapsed > Num.multiply(limitMs, 0.8) ? "warn" : "ok"
	const fill =
		elapsed === null ? 1 : Num.ReducerMin.combine(Num.divideUnsafe(elapsed, timing.probeLimitMs), 1)
	const shortest = shortestFittingInterval(form, timing)
	return h.div
		.attrs({ class: "space-y-1.5 rounded-md border p-3", "data-testid": "query-time-meter" })
		.children(
			HStack(h, { gap: "3", align: "baseline", justify: "between", className: "text-xs" }).children(
				Typography(h, { weight: "medium" }).children("Query time"),
				h.span
					.class(cn("tabular-nums", TONE_TEXT[tone]))
					.children(
						...(elapsed === null
							? [
									timing.failure === "query_too_much_memory"
										? "Out of memory"
										: `Over ${formatQuerySeconds(timing.probeLimitMs)}`,
								]
							: [
									formatQuerySeconds(elapsed),
									Typography(h, { tone: "muted" }).children(
										` of ${formatQuerySeconds(limitMs)}`,
									),
								]),
					),
			),
			h.div.class("relative h-1.5 overflow-hidden rounded-full bg-muted").children(
				h.div.attrs({
					class: cn("h-full rounded-full", TONE_FILL[tone]),
					style: `width: ${Num.multiply(fill, 100)}%`,
				}),
			),
			h.div
				.attrs({
					class: "relative h-3 text-3xs tabular-nums text-muted-foreground",
					"aria-hidden": "true",
				})
				.children(
					...Arr.map(METER_TICKS, (tickMs) =>
						h.span
							.attrs({
								class: cn(
									"absolute -translate-x-full whitespace-nowrap",
									tickMs === limitMs &&
										typographyClass({ tone: "foreground", weight: "medium" }),
								),
								style: `left: ${Num.multiply(Num.divideUnsafe(tickMs, timing.probeLimitMs), 100)}%`,
							})
							.children(formatQuerySeconds(tickMs)),
					),
				),
			HStack(h, { gap: "2", align: "center", justify: "between", wrap: true }).children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					meterNote(form, timing, interval, limitMs),
				),
				shortest !== null &&
					Button(h, { variant: "outline", size: "xs" }, [`Check every ${shortest} min`]).on(
						"click",
						Msg.ClickedUseInterval({ minutes: String(shortest) }),
					),
			),
		)
}

/** Cheaper filters for a query that is slow or close to its limit, each pointing at its line. */
const PerformanceHints = (h: H, sql: string) =>
	Arr.map(rawAlertPerformanceHints(sql), (hint) =>
		h.p
			.class("flex items-start gap-2 text-xs text-muted-foreground")
			.children(
				Icon(h, "BoltIcon", { size: 14, className: "mt-px shrink-0 text-severity-warn" }),
				h.span.children(
					Typography(h, { tone: "foreground", weight: "medium" }).children(`Line ${hint.line}: `),
					hint.message,
				),
			),
	)

const isNearLimit = (form: RuleForm, timing: AlertQueryTiming): boolean =>
	timing.elapsedMs === null ||
	timing.elapsedMs >
		Num.multiply(Num.multiply(alertQueryLimits(formIntervalMinutes(form)).timeSeconds, 1000), 0.5)

/** The SQL panel, the query time, the reducer, and the sample-count warning. */
export const RawQueryEditor = (h: H, v: EditorView, form: RuleForm) => {
	const timing = v.timing
	const isCollapsed = v.model.isSqlCollapsed
	const sampleWarning = rawAlertSampleCountWarning(
		form.rawQuerySql,
		Number.isNaN(Number(form.minimumSampleCount)) ? 0 : Number(form.minimumSampleCount),
	)
	return h.div.class("space-y-2").children(
		h.div.class("space-y-3").children(
			h.div.class("border rounded-md").children(
				SqlPanelHeader(h, {
					isCollapsed,
					issue: rawSqlIssue(form.rawQuerySql),
					toggled: Msg.ToggledSqlCollapsed(),
				}),
				!isCollapsed &&
					h.div.class("p-3 space-y-3").children(
						SqlEditor(h, {
							id: SQL_TEXTAREA_ID,
							label: "SQL query",
							value: form.rawQuerySql,
							onInput: (value) => Msg.ChangedField({ field: "rawQuerySql", value }),
						}),
						MacroChips(h),
					),
			),
			HStack(h, { gap: "3" }).children(
				Typography(h, { size: "2xs", tone: "muted", className: "ml-auto" }).children(
					"Targets ",
					InlineCode(h).children("alert rule"),
				),
			),
		),
		FormSelect(h, REDUCER_SELECT_ID, form.rawQueryReducer, REDUCER_OPTIONS, {
			className: "h-8 w-40",
			toView: (parts) =>
				HStack(h, { gap: "3", wrap: true }).children(
					Label(h, { className: "font-normal text-sm text-muted-foreground sm:text-sm" })
						.attr("for", "rule-raw-reducer")
						.children("Reduce each window by"),
					...parts,
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: "min-w-0 flex-1",
					}).children(
						"Return a numeric ",
						InlineCode(h).children("value"),
						". Optional: ",
						InlineCode(h).children("group"),
						" ",
						"to split, ",
						InlineCode(h).children("samples"),
						" for the count Min samples sums. No rows is a no-data check.",
					),
				),
		}),
		sampleWarning !== null &&
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children(sampleWarning),
		timing !== null && QueryTimeMeter(h, form, timing),
		...(timing !== null && isNearLimit(form, timing) ? PerformanceHints(h, form.rawQuerySql) : []),
	)
}

/** The macro chips: one-click inserts at the caret. */
const MacroChips = (h: H) =>
	HStack(h, { gap: "3", align: "start", className: stripClass("dashed") }).children(
		HStack(h, { gap: "1.5", align: "stretch", wrap: true, grow: true, className: "pt-2" }).children(
			...Arr.map(SQL_MACRO_HINTS, ([token]) =>
				MacroChipButton(h, token).on("click", Msg.ClickedSqlToken({ token })),
			),
		),
	)
