// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Raw SQL and PromQL editors, in place of the query builder. */
import type { View } from "effect/ui"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { CodeEditor } from "@maple/views/kit/CodeEditor"
import { Field, FieldDescription, FieldErrorText, FieldLabel } from "@maple/views/kit/Field"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Input } from "@maple/views/kit/Input"
import { SqlEditor } from "@maple/views/kit/SqlEditor"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Tooltip, TooltipPortal } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import type { FieldState } from "@maple/views/kit/field.helpers"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { tokenizePromql } from "@maple/views/lib/promql-highlight"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { isRunnablePromql, promqlSuggestionsOf, type PromqlState } from "./promql"
import { isRunnableSql, type RawSqlState, rawSqlErrorOf, rawSqlIssueOf } from "./raw-sql"
import { SQL_MACRO_HINTS, SqlPanelHeader } from "../../../kit/SqlPanelHeader"
import { isPromqlSource } from "./data"
import type { EditorH, EditorR, EditorView } from "./editor"
import { WidgetEditorMessage as Msg, PROMQL_TEXTAREA_ID, SQL_TEXTAREA_ID } from "./messages"
import { promqlVariablesOf } from "./update-source"

type Content = View.Content<Msg, EditorR>

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const targets = (h: EditorH, v: EditorView) =>
	Typography(h, { size: "2xs", tone: "muted", className: "ml-auto" }).children(
		"Targets ",
		InlineCode(h).children(v.state.visualization),
	)

const runPreview = (h: EditorH, isDisabled: boolean) =>
	Button(h, { size: "sm", isDisabled }, ["Run preview"]).on("click", Msg.ClickedRunPreview())

/** The tooltip trigger id of a chip, by position (variable names are free text). */
const chipTriggerId = (index: number): string => `widget-sql-chip-${index}`

const CHIP = "h-auto rounded-sm px-2 py-0.5 font-mono text-2xs sm:h-auto sm:text-2xs"
const MACRO_CHIP =
	"bg-surface-sunken text-muted-foreground hover:bg-surface-strong active:bg-surface-strong hover:text-foreground active:text-foreground"
const VARIABLE_CHIP = "bg-primary-a2 text-primary hover:bg-primary-a3 active:bg-primary-a3"

const BUCKET_IDS = {
	control: "widget-editor-sql-bucket",
	label: "widget-editor-sql-bucket-label",
	error: "widget-editor-sql-bucket-error",
}

const bucketField = (h: EditorH, rawSql: RawSqlState) => {
	const bucket = rawSql.draft.granularitySeconds
	return Field(h, { className: "flex-row items-center gap-2 pt-1.5 shrink-0", state: IDLE }).children(
		FieldLabel(h, {
			ids: BUCKET_IDS,
			className: "font-normal text-2xs text-muted-foreground whitespace-nowrap sm:text-2xs",
			state: IDLE,
		}).children("Bucket"),
		Input(h, {
			id: BUCKET_IDS.control,
			type: "number",
			size: "sm",
			className: "w-20 text-base sm:text-xs",
		})
			.attrs({ min: "1", placeholder: "auto" })
			.value(bucket === null ? "" : String(bucket))
			.on("input", ({ value }) => Msg.ChangedSqlBucket({ value })),
		Typography(h, { size: "2xs", tone: "muted" }).children("s"),
	)
}

/** The macro chips, a chip per dashboard variable (each a trigger of one description tooltip), and the bucket. */
const footer = (h: EditorH, v: EditorView, rawSql: RawSqlState) => {
	const chips = [
		...SQL_MACRO_HINTS,
		...Arr.map(
			v.model.variables,
			(variable) =>
				[
					`$${variable.name}`,
					`Dashboard variable: expands to the selected value, e.g. ServiceName IN ($${variable.name}). "All" expands to every value.`,
				] as const,
		),
	]
	const description = (triggerId: string): string =>
		Option.getOrElse(
			Arr.findFirst(chips, (_, index) => chipTriggerId(index) === triggerId).pipe(
				Option.map((found) => found[1]),
			),
			() => "",
		)
	// The portal sits after the row in block flow, so its brief in-place render moves no chip.
	return Tooltip(h, {
		key: "widget-sql-chip-tooltip",
		props: { id: "widget-sql-chip-tooltip" },
		view: (tooltip) =>
			h.div.children(
				HStack(h, { gap: "3", align: "start", className: stripClass("dashed") }).children(
					HStack(h, {
						gap: "1.5",
						align: "stretch",
						wrap: true,
						grow: true,
						className: "pt-2",
					}).children(
						...Arr.map(chips, ([token], index) =>
							tooltip
								.trigger(
									Button(
										h,
										{
											variant: "ghost",
											size: "xs",
											className: cn(
												index < SQL_MACRO_HINTS.length ? MACRO_CHIP : VARIABLE_CHIP,
												CHIP,
											),
										},
										[token],
									),
									chipTriggerId(index),
								)
								.on("click", Msg.ClickedSqlToken({ token })),
						),
					),
					bucketField(h, rawSql),
				),
				TooltipPortal(h, tooltip, { className: "max-w-xs" })?.children(
					description(tooltip.triggerId),
				) ?? null,
			),
	})
}

/** The Raw SQL tab's body: the `$__orgFilter` message, the panel, and Run preview. */
const rawSqlEditor = (h: EditorH, v: EditorView, rawSql: RawSqlState): ReadonlyArray<Content> => {
	const error = rawSqlErrorOf(rawSql.draft)
	return [
		...(error === null ? [] : [FieldErrorText(h, { className: "font-medium" }).children(error)]),
		h.div.class("space-y-3").children(
			h.div.class("border rounded-md").children(
				SqlPanelHeader(h, {
					isCollapsed: rawSql.isCollapsed,
					issue: rawSqlIssueOf(rawSql),
					toggled: Msg.ToggledSqlCollapsed(),
				}),
				!rawSql.isCollapsed &&
					h.div.class("p-3 space-y-3").children(
						SqlEditor(h, {
							id: SQL_TEXTAREA_ID,
							label: "SQL query",
							value: rawSql.draft.sql,
							onInput: (value) => Msg.ChangedSql({ value }),
						}),
						footer(h, v, rawSql),
					),
			),
			HStack(h, { gap: "3" }).children(runPreview(h, !isRunnableSql(rawSql)), targets(h, v)),
		),
	]
}

const idsOf = (base: string) => ({ control: base, label: `${base}-label`, error: `${base}-error` })
const QUERY_IDS = { ...idsOf(PROMQL_TEXTAREA_ID), description: `${PROMQL_TEXTAREA_ID}-description` }
const LEGEND_IDS = idsOf("widget-editor-promql-legend")
const STEP_IDS = idsOf("widget-editor-promql-step")

/** `Line 2, column 7` for an offset, as the error under the field names it. */
const positionOf = (query: string, offset: number): string => {
	const lines = Str.split(Str.slice(0, offset)(query), "\n")
	return `Line ${lines.length}, column ${Num.increment(Arr.last(lines).pipe(Option.getOrElse(() => "")).length)}`
}

const LIST_KEYS = new Set(["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"])

const queryField = (h: EditorH, v: EditorView, promql: PromqlState) => {
	const suggestions = promqlSuggestionsOf(promql, promqlVariablesOf(v.model))
	// Mid-word with suggestions open, the half-typed query is expected to be incomplete; Apply still checks it.
	const parseError = promql.completion !== null && suggestions.length > 0 ? null : promql.parseError
	const serverError = v.model.previewParseError
	const isInvalid = parseError !== null || serverError !== null
	const isListOpen = promql.completion !== null && suggestions.length > 0
	return Field(h, { state: { ...IDLE, isInvalid } }).children(
		FieldLabel(h, { ids: QUERY_IDS, state: IDLE }).children("PromQL query"),
		CodeEditor(h, {
			id: QUERY_IDS.control,
			label: "PromQL query",
			value: promql.draft.query,
			tokens: tokenizePromql(promql.draft.query),
			size: "auto",
			placeholder: "sum by (job) (rate(http_requests_total[$__rate_interval]))",
			describedBy: isInvalid ? QUERY_IDS.error : QUERY_IDS.description,
			error: parseError,
			completion:
				promql.completion === null
					? null
					: {
							caret: promql.caret,
							items: suggestions,
							activeIndex: Num.ReducerMin.combine(
								promql.completion.activeIndex,
								Num.ReducerMax.combine(0, Num.decrement(suggestions.length)),
							),
							onPick: (index) => Msg.PickedPromqlSuggestion({ index }),
						},
			onInput: (value) => Msg.ChangedPromql({ value }),
			onKeyDown: ({ key, ctrl }) =>
				(key === " " && ctrl) || (isListOpen && LIST_KEYS.has(key))
					? Msg.PressedPromqlKey({ key })
					: undefined,
			onKeyUp: ({ key }) => Msg.ReleasedPromqlKey({ key }),
			onClick: Msg.ClickedPromqlEditor(),
			onBlur: Msg.BlurredPromqlEditor(),
		}),
		parseError !== null
			? FieldErrorText(h)
					.attr("id", QUERY_IDS.error)
					.children(`${positionOf(promql.draft.query, parseError.from)}: ${parseError.message}`)
			: serverError !== null
				? FieldErrorText(h).attr("id", QUERY_IDS.error).children(serverError)
				: FieldDescription(h, { ids: QUERY_IDS, state: IDLE }).children(
						"Dashboard variables work as ",
						InlineCode(h).children("$name"),
						", plus ",
						InlineCode(h).children("$__interval"),
						", ",
						InlineCode(h).children("$__rate_interval"),
						" and ",
						InlineCode(h).children("$__range"),
						". Ctrl+Space suggests names.",
					),
	)
}

const legendField = (h: EditorH, promql: PromqlState) =>
	Field(h, { className: "grow", state: IDLE }).children(
		FieldLabel(h, { ids: LEGEND_IDS, state: IDLE }).children("Legend"),
		Input(h, { id: LEGEND_IDS.control, size: "sm", className: "font-mono text-base sm:text-xs" })
			.attr("placeholder", "{{job}}")
			.value(promql.draft.legendFormat)
			.on("input", ({ value }) => Msg.ChangedPromqlLegend({ value })),
	)

const stepField = (h: EditorH, promql: PromqlState) => {
	const step = promql.draft.minStepSeconds
	return Field(h, { className: "w-28 shrink-0", state: IDLE }).children(
		FieldLabel(h, { ids: STEP_IDS, state: IDLE }).children("Min step (s)"),
		Input(h, { id: STEP_IDS.control, type: "number", size: "sm", className: "text-base sm:text-xs" })
			.attrs({ min: "1", placeholder: "15" })
			.value(step === null ? "" : String(step))
			.on("input", ({ value }) => Msg.ChangedPromqlMinStep({ value })),
	)
}

/** The PromQL tab's body: the query, its legend and step, and Run preview. */
const promqlEditor = (h: EditorH, v: EditorView, promql: PromqlState): ReadonlyArray<Content> => [
	VStack(h, { gap: "4" }).children(
		queryField(h, v, promql),
		HStack(h, { gap: "3", align: "start" }).children(legendField(h, promql), stepField(h, promql)),
		HStack(h, { gap: "3" }).children(runPreview(h, !isRunnablePromql(promql)), targets(h, v)),
	),
]

export const sourceEditor = (h: EditorH, v: EditorView): ReadonlyArray<Content> =>
	isPromqlSource(v.model) && v.model.promql !== null
		? promqlEditor(h, v, v.model.promql)
		: v.model.rawSql !== null
			? rawSqlEditor(h, v, v.model.rawSql)
			: []
