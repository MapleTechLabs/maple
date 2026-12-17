// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The list widget's panel: source, root spans, filter, limit and columns, in place of the query panels. */
import type { View } from "effect/ui"
import { buildTimeseriesQuerySpec, createQueryDraft } from "@maple/query-client/query-builder"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { HStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type { EditorState, ListDataSource } from "./editor-state"
import { buildListLogsParams } from "./list-logs-params"
import { getListPerformanceHints } from "./performance-hints"
import { ProductEdit } from "./product-edit"
import { type AutocompleteLookup, lookupField } from "../../../kit/autocomplete-lookups"
import { WhereField } from "../../../kit/WhereField"
import { autocompleteWindowOf } from "./data"
import type { EditorH, EditorR, EditorView } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import { listColumnRow, MountListColumnDrag } from "./view-list-column"
import { providerValuesOf } from "./where-inputs"

type Content = View.Content<Msg, EditorR>

const product = (edit: ProductEdit): Msg => Msg.ChangedProduct({ edit })

const SOURCE_OPTIONS: ReadonlyArray<{ value: ListDataSource; label: string }> = [
	{ value: "traces", label: "Traces" },
	{ value: "logs", label: "Logs" },
	{ value: "product_events", label: "Product events" },
]

const FILTER_PLACEHOLDER = {
	traces: 'service.name = "api" AND has_error = true',
	logs: 'service.name = "api" AND severity = "ERROR"',
	product_events: 'event.name = "signup_completed" AND country = "DE"',
} as const

const KNOWN_FIELDS = {
	traces: [
		"traceId",
		"timestamp",
		"spanId",
		"serviceName",
		"spanName",
		"durationMs",
		"statusCode",
		"spanKind",
		"hasError",
	],
	logs: ["timestamp", "severityText", "severityNumber", "serviceName", "body", "traceId", "spanId"],
	product_events: [
		"timestamp",
		"eventName",
		"kind",
		"source",
		"host",
		"pagePath",
		"url",
		"serviceName",
		"userId",
		"groupId",
		"visitorId",
		"sessionId",
		"traceId",
	],
} as const

const ATTRIBUTE_PREFIX = {
	traces: "spanAttributes.",
	logs: "logAttributes.",
	product_events: "attributes.",
} as const

/** The lookups that hold each source's own keys: a log list suggests log keys, not span keys. */
const ATTRIBUTE_LOOKUPS = {
	traces: { attr: "spanAttributeKeys", resource: "resourceAttributeKeys" },
	logs: { attr: "logAttributeKeys", resource: "logResourceAttributeKeys" },
} as const satisfies Record<string, Readonly<Record<"attr" | "resource", AutocompleteLookup>>>

const lookupNames = (v: EditorView, lookup: string): ReadonlyArray<string> =>
	lookupField(v.slots?.[lookup], "keys")

/** The known columns, then the source's attribute keys under their map prefix. */
export const suggestedFieldsOf = (v: EditorView, source: ListDataSource): ReadonlyArray<string> => {
	const prefix = ATTRIBUTE_PREFIX[source]
	const dynamic =
		source === "product_events"
			? Arr.map(lookupNames(v, "productEventAttributeKeys"), (key) => `${prefix}${key}`)
			: [
					...Arr.map(lookupNames(v, ATTRIBUTE_LOOKUPS[source].attr), (key) => `${prefix}${key}`),
					...Arr.map(
						lookupNames(v, ATTRIBUTE_LOOKUPS[source].resource),
						(key) => `resourceAttributes.${key}`,
					),
				]
	return [...KNOWN_FIELDS[source], ...dynamic]
}

const filterWarnings = (source: ListDataSource, whereClause: string): ReadonlyArray<string> =>
	source === "logs"
		? buildListLogsParams(whereClause, 1).warnings
		: buildTimeseriesQuerySpec({
				...createQueryDraft(0),
				dataSource: source,
				whereClause,
				aggregation: "count",
			}).warnings

const warningList = (h: EditorH, warnings: ReadonlyArray<string>): ReadonlyArray<Content> =>
	warnings.length === 0
		? []
		: [
				Alert(h, { variant: "warn", size: "sm" }).children(
					Icon(h, "CircleWarningIcon", { size: 14 }),
					AlertDescription(h, "text-severity-warn").children(
						h.ul
							.class("space-y-1")
							.children(...Arr.map(warnings, (warning) => h.li.children(warning))),
					),
				),
			]

/** The traces list's performance hints: slow clauses, and what the root-span MV speeds up. */
const performanceHints = (h: EditorH, state: EditorState): ReadonlyArray<Content> => {
	if (state.listDataSource !== "traces") return []
	const parsedLimit = Number.parseInt(state.listLimit, 10)
	const hints = getListPerformanceHints(
		state.listWhereClause,
		Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 25,
		state.listRootOnly,
	)
	const slow = Arr.filter(hints, (hint) => hint.speed === "slow")
	const fast = Arr.filter(hints, (hint) => hint.speed === "fast")
	if (slow.length === 0 && fast.length === 0) return []
	const callout = (variant: "warn" | "ok", className: string, reasons: typeof hints) =>
		Alert(h, { variant, size: "sm" }).children(
			AlertDescription(h, `gap-1 text-2xs ${className}`).children(
				...Arr.map(reasons, (hint) => h.p.children(hint.reason)),
			),
		)
	return [
		h.div
			.class("mt-1.5 space-y-1.5")
			.children(
				slow.length > 0 && callout("warn", "text-severity-warn", slow),
				fast.length > 0 && callout("ok", "text-severity-info", fast),
			),
	]
}

const labelled = (h: EditorH, label: string, className: string, children: ReadonlyArray<Content>) =>
	h.div.class(className).children(Eyebrow(h, { variant: "label", as: "p" }, [label]), ...children)

const listLimit = (h: EditorH, state: EditorState) =>
	labelled(h, "Limit", "space-y-1.5", [
		Input(h, { id: "widget-list-limit", type: "number", className: "w-32" })
			.attrs({ placeholder: "25", min: "1", max: "200" })
			.value(state.listLimit)
			.on("input", ({ value }) => product(ProductEdit.ChangedListLimit({ value }))),
		Typography(h, { size: "3xs", tone: "muted", as: "p" }).children(
			"Max 200. Recommended: 25-50 for dashboard widgets.",
		),
	])

const rootOnly = (h: EditorH, state: EditorState) =>
	SettingRow(h, {
		ids: {
			control: "list-root-only-input",
			label: "list-root-only-label",
			description: "list-root-only-description",
		},
		label: "Root spans only",
		description: "Uses pre-aggregated data for faster queries",
		filled: state.listRootOnly,
		control: SwitchControl(h, {
			id: "list-root-only",
			inputId: "list-root-only-input",
			isChecked: state.listRootOnly,
			labelledBy: "list-root-only-label",
			describedBy: "list-root-only-description",
			isFilled: state.listRootOnly,
			onToggle: product(ProductEdit.ToggledListRootOnly()),
		}),
	})

const filterField = (h: EditorH, v: EditorView, state: EditorState) => {
	const source = state.listDataSource
	const window = autocompleteWindowOf(v.model, v.timeZone)
	return WhereField(h, {
		key: "widget-list-filter",
		props: {
			id: "widget-list-filter",
			value: state.listWhereClause,
			ariaLabel: "List filter",
			placeholder: FILTER_PLACEHOLDER[source],
			rows: 1,
			textareaClassName: "min-h-[32px] resize-y text-base sm:text-xs",
			dataSource: source,
			values: providerValuesOf(v, source),
			lookups: {
				attr:
					window === null
						? null
						: source === "logs"
							? { _tag: "Span", source: "logs", ...window }
							: { _tag: "Span", ...window },
				resource:
					window === null
						? null
						: source === "logs"
							? { _tag: "Resource", source: "logs", ...window }
							: { _tag: "Resource", ...window },
			},
		},
		onEmit: (event) =>
			event._tag === "RequestedExpression"
				? product(ProductEdit.ChangedListWhere({ value: event.expression }))
				: undefined,
	})
}

export const listPanel = (h: EditorH, v: EditorView, state: EditorState): ReadonlyArray<Content> => {
	const source = state.listDataSource
	const fields = suggestedFieldsOf(v, source)
	return [
		h.div.class("space-y-5").children(
			labelled(h, "Data Source", "space-y-1.5", [
				SegmentedSelect(h, {
					options: SOURCE_OPTIONS,
					value: source,
					onChange: (next) => product(ProductEdit.SetListSource({ source: next })),
					size: "sm",
					ariaLabel: "Data source",
					className: "*:px-4 *:text-xs",
				}),
			]),
			source === "traces" && rootOnly(h, state),
			labelled(h, "Filter", "space-y-1.5", [
				filterField(h, v, state),
				...warningList(h, filterWarnings(source, state.listWhereClause)),
				...performanceHints(h, state),
			]),
			listLimit(h, state),
			labelled(h, "Columns", "space-y-2", [
				h.div
					.class("space-y-2")
					.onMount(MountListColumnDrag())
					.children(
						...Arr.map(state.listColumns, (column, index) =>
							listColumnRow(h, column, index, v.model.listFieldFocus === index ? fields : null),
						),
					),
				Button(h, { variant: "outline", size: "sm" }, ["+ Column"]).on(
					"click",
					product(ProductEdit.AddedListColumn()),
				),
			]),
		),
		HStack(h, { gap: "3" }).children(
			Button(h, { size: "sm" }, ["Run preview"]).on("click", Msg.ClickedRunPreview()),
		),
	]
}
