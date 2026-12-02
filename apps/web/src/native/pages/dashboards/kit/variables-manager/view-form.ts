// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open draft's form, as the Foldkit `variables-manager/view-form`. */
import type { View } from "@effect/ui"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { SettingRow } from "@maple/views/kit/SettingRow"
import { VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	METRIC_TYPE_LABELS,
	METRIC_TYPES,
	SOURCE_ITEMS,
	TYPE_OPTIONS,
	VARIABLE_TYPES,
} from "../../../../../page/dashboards/kit/variables-manager/derive"
import { type H, type Variable, VariablesManagerMessage as Msg, type VariablesManagerModel } from "./def"
import { itemsOf, SelectField, TextField } from "./view-fields"

type Model = VariablesManagerModel
type QueryVariable = Extract<Variable, { type: "query" }>

const Grid = (h: H, children: ReadonlyArray<View.Content<Msg>>) =>
	h.div.class("grid grid-cols-2 gap-3").children(...children)

const QuerySourceFields = (h: H, id: string, model: Model, variable: QueryVariable) => {
	const source = variable.source
	return Grid(h, [
		SelectField(h, id, model, {
			key: "sourceSelect",
			selectId: `${id}-source`,
			label: "Values from",
			entries: itemsOf(SOURCE_ITEMS),
		}),
		...(source.kind === "facet"
			? []
			: [
					TextField(h, id, model, {
						field: "attributeKey",
						label: source.kind === "promql" ? "Label" : "Attribute key",
						placeholder: source.kind === "promql" ? "handler" : "http.route",
					}),
				]),
		...(source.kind === "promql"
			? [
					TextField(h, id, model, {
						field: "metricNames",
						label: "Series selector",
						placeholder: 'http_requests_total{job="api"}',
					}),
				]
			: []),
		...(source.kind === "metric"
			? [
					TextField(h, id, model, {
						field: "metricNames",
						label: "Metrics",
						placeholder: "http.server.duration",
					}),
					SelectField(h, id, model, {
						key: "metricTypeSelect",
						selectId: `${id}-metric-type`,
						label: "Metric type",
						entries: itemsOf(
							Arr.map(METRIC_TYPES, (value) => ({ value, label: METRIC_TYPE_LABELS[value] })),
						),
					}),
				]
			: []),
	])
}

const IncludeAllRow = (h: H, id: string, variable: Variable) => {
	const base = `${id}-include-all`
	const isChecked = variable.includeAll === true
	return SettingRow(h, {
		ids: { control: `${base}-input`, label: `${base}-label`, description: `${base}-description` },
		label: Typography(h, { size: "xs" }).children('Include "All" option'),
		description: "All drops the filter in query builders and expands to every value in SQL.",
		filled: isChecked,
		control: SwitchControl(h, {
			id: base,
			inputId: `${base}-input`,
			isChecked,
			isFilled: isChecked,
			labelledBy: `${base}-label`,
			describedBy: `${base}-description`,
			onToggle: Msg.ToggledIncludeAll(),
		}),
	})
}

export const VariableForm = (h: H, id: string, model: Model, variable: Variable, error: string | null) =>
	VStack(h, { gap: "3" }).children(
		Grid(h, [
			TextField(h, id, model, {
				field: "name",
				label: "Name",
				placeholder: "service",
				isInvalid: error !== null,
				autoFocus: variable.name === "",
				error,
				description:
					variable.name === ""
						? null
						: [
								"Reference it as ",
								InlineCode(h).children(`$${variable.name}`),
								" in widget filters and SQL.",
							],
			}),
			TextField(h, id, model, {
				field: "label",
				label: "Label",
				placeholder: variable.name === "" ? "Optional display label" : variable.name,
			}),
		]),
		Grid(h, [
			SelectField(h, id, model, {
				key: "typeSelect",
				selectId: `${id}-type`,
				label: "Type",
				entries: itemsOf(Arr.map(VARIABLE_TYPES, (value) => ({ value, label: TYPE_OPTIONS[value] }))),
			}),
			TextField(h, id, model, {
				field: "defaultValue",
				label: "Default value",
				placeholder: "Optional",
			}),
		]),
		variable.type === "query" && QuerySourceFields(h, id, model, variable),
		variable.type === "custom" &&
			TextField(h, id, model, {
				field: "options",
				label: "Options (comma-separated)",
				placeholder: "production, staging, development",
				isTextarea: true,
			}),
		variable.type !== "textbox" && IncludeAllRow(h, id, variable),
	)
