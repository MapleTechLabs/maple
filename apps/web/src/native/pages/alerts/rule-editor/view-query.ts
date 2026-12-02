// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The "When" card: the query mode, and the built-in signals, anomaly scope, query builder or SQL. */
import type { AlertSignalType, AnomalySignalType } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { GROUP_BY_OPTIONS } from "@maple/query-engine/query-builder"
import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { cn } from "@maple/ui/lib/utils"
import { ANOMALY_SIGNAL_LABELS, ANOMALY_SIGNALS } from "@maple/web-data/alerts/anomaly-rule"
import { signalTypeToKind } from "@maple/web-data/alerts/rule-modes"
import { Button } from "@maple/views/kit/Button"
import { Combobox, inputId } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { Panel } from "@maple/views/kit/Panel"
import { Radio, type RadioGroupConfig } from "@maple/views/kit/RadioGroup"
import { MultiSegmentedSelect, SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import { KIND_SELECT_ID } from "../../../../page/alerts/editor/form-steps"
import type { RuleForm } from "../../../../page/alerts/editor/form"
import type { SignalKind } from "../../../../page/alerts/editor/message"
import type { QueryDraft } from "../../../../page/kit/query-builder/draft"
import type { WhereClauseAutocompleteValues } from "../../../../page/kit/query-builder/where-clause-autocomplete"
import { KEY_PATTERN } from "../../../../page/kit/query-builder/condition-fields"
import { denialTooltip } from "../../../../page/kit/session-grants"
import { QueryPanel } from "../../../kit/query-panel/QueryPanel"
import { slotField } from "../../../queries/rule-editor"
import { FormSelect } from "./form-select"
import { RuleEditorMessage as Msg } from "./messages"
import { RawQueryEditor } from "./view-sql"
import { lookupWindowOf } from "./state"
import { type EditorView, facetsOf, type H } from "./view-state"
import { AsyncResult } from "effect/reactivity"

const KIND_OPTIONS: ReadonlyArray<{ value: SignalKind; label: string }> = [
	{ value: "builtin", label: "Built-in" },
	{ value: "builder_query", label: "Query builder" },
	{ value: "raw_query", label: "SQL" },
	{ value: "anomaly", label: "Anomaly" },
]

const KIND_HINT = new Map<SignalKind, string>([
	["builtin", "Five common signals on root spans. Switching modes carries the filters over."],
	["builder_query", "Same builder as dashboards. Switching to Built-in keeps what it can express."],
	["raw_query", "ClickHouse SQL, replayed per evaluation window."],
	["anomaly", "No query to write: Maple's anomaly detector decides what is unusual."],
])

const ANOMALY_DESCRIPTION =
	"Pages when Maple detects unusual error rate, latency, throughput, error spikes or log volume. The most specific anomaly rule handles each anomaly."
const SCOPE_NEEDED_NOTE =
	"Pick at least one service, environment or signal. Maple's default anomaly rule already covers everything."
const DEFAULT_ANOMALY_NOTE =
	"This is the default anomaly rule. It handles every anomaly no narrower rule covers, so its scope stays empty and it stays on."

const BUILTIN_SIGNALS: ReadonlyArray<{
	value: AlertSignalType
	label: string
	hint: string
	icon: IconName
}> = [
	{ value: "error_rate", label: "Error rate", hint: "failed / all", icon: "CircleXmarkIcon" },
	{ value: "p95_latency", label: "P95", hint: "latency", icon: "ClockIcon" },
	{ value: "p99_latency", label: "P99", hint: "tail latency", icon: "ArrowTrendUpIcon" },
	{ value: "apdex", label: "Apdex", hint: "satisfaction", icon: "CircleCheckIcon" },
	{ value: "throughput", label: "Throughput", hint: "requests / window", icon: "PulseIcon" },
]

const SIGNAL_CLASS = cn(
	"group flex cursor-pointer flex-col items-start gap-0.5 border-b-2 border-transparent px-3 py-2.5 text-left",
	"focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
	"data-[checked]:border-primary data-[checked]:bg-surface-sunken",
	"[&:not([data-checked])]:hover:bg-surface-faint [&:not([data-checked])]:active:bg-surface-faint",
)

const SignalRadios = (h: H, form: RuleForm) => {
	const config: RadioGroupConfig<Msg> = {
		value: Option.some(form.signalType),
		items: Arr.map(BUILTIN_SIGNALS, (signal) => ({
			value: signal.value,
			id: `rule-signal-${signal.value}`,
			inputId: `rule-signal-${signal.value}-input`,
		})),
		onSelect: (value) => Msg.PickedSignal({ value }),
		onMove: (item) => Msg.PickedSignal({ value: item.value }),
	}
	return h.div
		.attrs({
			"aria-label": "Built-in signal",
			class: "grid grid-cols-2 border-b sm:grid-cols-5",
			role: "radiogroup",
		})
		.children(
			...Arr.flatMap(BUILTIN_SIGNALS, (signal) =>
				Radio(h, config, signal.value, SIGNAL_CLASS, {
					children: [
						HStack(h, {
							gap: "1.5",
							align: "center",
							as: "span",
							className: typographyClass({ size: "sm", weight: "medium" }),
						}).children(
							Icon(h, signal.icon, {
								size: 14,
								className: "shrink-0 text-muted-foreground group-data-[checked]:text-primary",
							}),
							signal.label,
						),
						h.span.class("pl-5 text-2xs text-muted-foreground").children(signal.hint),
					],
				}),
			),
		)
}

type ChipsOptions = Readonly<{
	items: ReadonlyArray<string>
	placeholder: string
	emptyText: string
	className?: string | undefined
	wrapperClassName?: string | undefined
	isDisabled?: boolean | undefined
}>

/** A chips-mode combobox; its selection is the form's. */
const ChipsPicker = (h: H, id: string, selected: ReadonlyArray<string>, options: ChipsOptions) =>
	Combobox(h, {
		key: `alert-rule-combo-${id}`,
		props: { id, mode: "multiple", items: options.items, selected },
		onEmit: (event) =>
			event._tag === "ChangedSelection"
				? Msg.ChangedChips({ id, selected: event.selected })
				: undefined,
		view: (combobox) =>
			(options.wrapperClassName === undefined ? h.div : h.div.class(options.wrapperClassName)).children(
				ComboboxChipsView(h, combobox, {
					items: options.items,
					placeholder: options.placeholder,
					emptyText: options.emptyText,
					className: options.className,
					isDisabled: options.isDisabled,
				}),
			),
	})

/** The traces group-by choices: the built-in dimensions and the span attributes as `attr.*`. */
const groupByItems = (v: EditorView): ReadonlyArray<string> => [
	...new Set([
		...Arr.map(
			Arr.filter(GROUP_BY_OPTIONS.traces, (option) => option.value !== "none"),
			(option) => option.value,
		),
		...Arr.map(slotField(v.slots, "spanAttributeKeys", "keys"), (key) => `attr.${key}`),
	]),
]

const BuiltinRow = (
	h: H,
	text: string,
	htmlFor: string,
	hint: string | undefined,
	control: ReturnType<typeof ChipsPicker> | ReturnType<typeof h.div>,
) =>
	h.div
		.class("grid items-start gap-1 sm:grid-cols-[120px_minmax(0,1fr)] sm:gap-3")
		.children(
			Label(h, { className: "pt-2 font-normal text-sm text-muted-foreground sm:text-sm" })
				.attr("for", htmlFor)
				.children(text),
			h.div
				.class("min-w-0 space-y-1")
				.children(
					control,
					hint !== undefined &&
						Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(hint),
				),
		)

const BuiltinForm = (h: H, v: EditorView, form: RuleForm) => {
	const hasServices = form.serviceNames.length > 0
	const services = facetsOf(v, "services")
	return Panel(h, {}).children(
		SignalRadios(h, form),
		h.div.class("space-y-2 p-3").children(
			BuiltinRow(
				h,
				"Services",
				inputId("rule-services"),
				undefined,
				ChipsPicker(h, "rule-services", form.serviceNames, {
					items: services,
					placeholder: hasServices ? "Add service…" : "All services",
					emptyText: "No services match",
				}),
			),
			BuiltinRow(
				h,
				"Environment",
				inputId("rule-environments"),
				undefined,
				ChipsPicker(h, "rule-environments", form.environments, {
					items: facetsOf(v, "environments"),
					placeholder: form.environments.length === 0 ? "All environments" : "Add environment…",
					emptyText: "No environments match",
				}),
			),
			BuiltinRow(
				h,
				"Split by",
				inputId("rule-group-by"),
				hasServices ? "Each selected service is already its own group." : undefined,
				ChipsPicker(h, "rule-group-by", form.groupBy, {
					items: groupByItems(v),
					placeholder: form.groupBy.length === 0 ? "service.name" : "",
					emptyText: "No fields match",
					className: typographyClass({ size: "xs", mono: true }),
					wrapperClassName: "w-full",
					isDisabled: hasServices,
				}),
			),
			BuiltinRow(
				h,
				"Exclude",
				inputId("rule-exclude"),
				undefined,
				ChipsPicker(h, "rule-exclude", form.excludeServiceNames, {
					items: services,
					placeholder: hasServices ? "Only applies to all services" : "Skip these services",
					emptyText: "No services match",
					isDisabled: hasServices,
				}),
			),
			form.signalType === "apdex" &&
				BuiltinRow(
					h,
					"Apdex target",
					"apdex-threshold",
					undefined,
					InputGroup(h, { className: "w-40" }).children(
						InputGroupInput(h, {
							id: "apdex-threshold",
							type: "number",
							controlClassName: typographyClass({ numeric: true }),
						})
							.attr("inputmode", "numeric")
							.value(form.apdexThresholdMs)
							.on("input", ({ value }) =>
								Msg.ChangedField({ field: "apdexThresholdMs", value }),
							),
						InputGroupAddon(h, { align: "inline-end" }).children(
							InputGroupText(h).children("ms"),
						),
					),
				),
		),
		HStack(h, {
			gap: "2",
			align: "center",
			justify: "between",
			wrap: true,
			className: "border-t border-dashed px-3 py-2 text-xs text-muted-foreground",
		}).children(
			h.span.children(
				"Measured on root spans. A service that records failures on child spans and returns success from its entry point stays healthy here.",
			),
			Button(h, { variant: "link", size: "xs" }, ["Open in query builder"]).on(
				"click",
				Msg.ClickedOpenInBuilder(),
			),
		),
	)
}

const ANOMALY_SIGNALS_ID = "rule-anomaly-signals"

/** An anomaly rule's scope: services, environments and detector signals, each empty for all. */
const AnomalyForm = (h: H, v: EditorView, form: RuleForm) => {
	const isLocked = v.isDefault
	const isUnscoped =
		form.serviceNames.length === 0 && form.environments.length === 0 && form.anomalySignals.length === 0
	return Panel(h, {}).children(
		h.div.class("space-y-1 border-b px-3 py-2.5").children(
			Typography(h, { size: "sm", tone: "foreground", as: "p" }).children(ANOMALY_DESCRIPTION),
			isLocked
				? HStack(h, {
						gap: "1.5",
						align: "start",
						className: typographyClass({ size: "xs", tone: "muted" }),
					}).children(
						Icon(h, "LockIcon", { size: 12, className: "mt-0.5 shrink-0" }),
						h.span.children(DEFAULT_ANOMALY_NOTE),
					)
				: isUnscoped &&
						Typography(h, { size: "xs", tone: "warning", as: "p" }).children(SCOPE_NEEDED_NOTE),
		),
		h.div.class("space-y-2 p-3").children(
			BuiltinRow(
				h,
				"Services",
				inputId("rule-services"),
				"Empty covers every service.",
				ChipsPicker(h, "rule-services", form.serviceNames, {
					items: facetsOf(v, "services"),
					placeholder: form.serviceNames.length > 0 ? "Add service…" : "All services",
					emptyText: "No services match",
					isDisabled: isLocked,
				}),
			),
			BuiltinRow(
				h,
				"Environment",
				inputId("rule-environments"),
				"Empty covers every environment.",
				ChipsPicker(h, "rule-environments", form.environments, {
					items: facetsOf(v, "environments"),
					placeholder: form.environments.length === 0 ? "All environments" : "Add environment…",
					emptyText: "No environments match",
					isDisabled: isLocked,
				}),
			),
			BuiltinRow(
				h,
				"Signals",
				ANOMALY_SIGNALS_ID,
				form.anomalySignals.length === 0
					? "None picked: every signal pages."
					: "Only the picked signals page.",
				h.div.attr("id", ANOMALY_SIGNALS_ID).children(
					MultiSegmentedSelect<AnomalySignalType, Msg>(h, {
						options: Arr.map(ANOMALY_SIGNALS, (signal) => ({
							value: signal,
							label: ANOMALY_SIGNAL_LABELS[signal],
							ariaLabel: ANOMALY_SIGNAL_LABELS[signal],
						})),
						value: form.anomalySignals,
						onToggle: (signal) => Msg.ToggledAnomalySignal({ signal }),
						size: "sm",
						ariaLabel: "Anomaly signals",
						isDisabled: isLocked,
						className: "flex-wrap",
					}),
				),
			),
		),
	)
}

/** `autocompleteValues[query.dataSource]`: what the where editor suggests, from the lookups read. */
export const whereValuesOf = (v: EditorView, query: QueryDraft): WhereClauseAutocompleteValues => {
	const field = (lookup: string, name: string) => slotField(v.slots, lookup, name)
	switch (query.dataSource) {
		case "traces":
			return {
				services: field("tracesFacets", "services"),
				spanNames: field("tracesFacets", "spanNames"),
				environments: field("tracesFacets", "environments"),
				httpMethods: field("tracesFacets", "httpMethods"),
				httpStatusCodes: field("tracesFacets", "httpStatusCodes"),
				attributeKeys: field("spanAttributeKeys", "keys"),
				resourceAttributeKeys: field("resourceAttributeKeys", "keys"),
			}
		case "logs":
			return {
				services: field("logsFacets", "services"),
				severities: field("logsFacets", "severities"),
				attributeKeys: field("spanAttributeKeys", "keys"),
				resourceAttributeKeys: field("resourceAttributeKeys", "keys"),
			}
		case "metrics": {
			const keys = AsyncResult.isSuccess(v.queries.metricKeys) ? v.queries.metricKeys.value : null
			const options = AsyncResult.isSuccess(v.queries.metricOptions)
				? v.queries.metricOptions.value
				: null
			return {
				metricTypes: [...QUERY_BUILDER_METRIC_TYPES],
				// The org-wide keys stand in until a picked metric's own keys arrive.
				attributeKeys: keys === null ? field("metricAttributeKeys", "keys") : [...keys.attributes],
				services: [...(options?.services ?? [])],
			}
		}
		case "product_events":
			return {
				eventNames: field("productEventNames", "keys"),
				attributeKeys: field("productEventAttributeKeys", "keys"),
				propertyKeys: Arr.filter(
					[
						...Arr.map(field("productUserPropertyKeys", "keys"), (key) => `person.${key}`),
						...Arr.map(field("productGroupPropertyKeys", "keys"), (key) => `account.${key}`),
					],
					(key) => KEY_PATTERN.test(key),
				),
			}
	}
}

/** The dashboard query panel without Clone, Remove or the visibility box. */
const BuilderPanel = (h: H, v: EditorView, form: RuleForm) => {
	const draft = form.queryBuilderDraft
	const metricKeys = AsyncResult.isSuccess(v.queries.metricKeys) ? v.queries.metricKeys.value : null
	const metricOptions = AsyncResult.isSuccess(v.queries.metricOptions)
		? v.queries.metricOptions.value
		: null
	return h.div.class("space-y-1.5").children(
		QueryPanel(h, {
			key: `alert-rule-query-${draft.id}`,
			props: {
				query: draft,
				index: 0,
				canRemove: false,
				intervalPlaceholder: "Auto",
				hasHeaderActions: false,
				hasVisibilityToggle: false,
				metricOptions: metricOptions?.options ?? [],
				metricSearch: v.model.metricSearch,
				breakdownKeys: metricKeys ?? { attributes: [], resources: [] },
				values: whereValuesOf(v, draft),
				window: lookupWindowOf(v.model, v.props.context.timeZone),
			},
			onEmit: (event) =>
				event._tag === "ChangedQuery"
					? Msg.ChangedQuery({ change: event.change })
					: event._tag === "PickedMetric"
						? Msg.PickedMetric({ value: event.value })
						: event._tag === "ChangedMetricSearch"
							? Msg.ChangedMetricSearch({ search: event.search })
							: undefined,
		}),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Each group is checked on its own and gets its own incident.",
		),
	)
}

/** "When": the mode switch and the mode's own form; `form` is the evaluated draft. */
export const QuerySection = (h: H, v: EditorView, form: RuleForm) => {
	const kind = signalTypeToKind(form.signalType)
	// A SQL rule runs as the org on every evaluation, so writing one needs `query:sql`.
	const sqlLock =
		kind !== "raw_query" && !Policy.can(v.grants, "query:sql") ? denialTooltip("query:sql") : undefined
	const kinds = v.isDefault
		? Arr.map(KIND_OPTIONS, (option) => ({ ...option, isDisabled: option.value !== "anomaly" }))
		: Arr.map(KIND_OPTIONS, (option) =>
				option.value === "raw_query" && sqlLock !== undefined
					? { ...option, isDisabled: true, lockedReason: sqlLock }
					: option,
			)
	return h.div.class("space-y-2").children(
		HStack(h, { gap: "3", wrap: true }).children(
			// Four modes outgrow a phone's width: below `sm` the switch is a select.
			FormSelect(h, KIND_SELECT_ID, kind, kinds, {
				className: "w-full",
				ariaLabel: "Query mode",
				toView: (parts) => h.div.class("w-full sm:hidden").children(...parts),
			}),
			SegmentedSelect(h, {
				options: kinds,
				value: kind,
				onChange: (next) => Msg.ClickedSignalKind({ kind: next }),
				ariaLabel: "Query mode",
				className: "max-sm:hidden",
			}),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "min-w-0 flex-1" }).children(
				v.model.kindNotice ?? KIND_HINT.get(kind) ?? "",
			),
		),
		kind === "anomaly"
			? AnomalyForm(h, v, form)
			: kind === "builtin"
				? BuiltinForm(h, v, form)
				: kind === "builder_query"
					? BuilderPanel(h, v, form)
					: RawQueryEditor(h, v, form),
	)
}
