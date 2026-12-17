import type { McpToolRegistrar } from "./types"
import { Effect, Schema, Array as Arr, String as Str } from "effect"
import {
	DASHBOARD_SCHEMA_SECTIONS,
	renderDashboardSchemaIndex,
	renderDashboardSchemaSection,
} from "../lib/dashboard-schema-doc"
import { DASHBOARD_TEMPLATES } from "@maple/backend/dashboard-templates"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const TOOL = "describe_dashboard_schema"

/** Sections this tool serves: the widget-schema reference plus create_dashboard's template catalogue. */
const SECTIONS = [...DASHBOARD_SCHEMA_SECTIONS, "templates"] as const

// What list_metrics must show before a metric template has data: every required prefix, and one
// of a family that instrumentation renamed (a runtime's current and older names).
const metricPrefixesOf = (t: (typeof DASHBOARD_TEMPLATES)[number]): string => {
	const prefixes = (list: ReadonlyArray<string> | undefined) =>
		Arr.map(
			Arr.filter(list ?? [], (prefix) => prefix !== ""),
			(prefix) => `\`${prefix}*\``,
		)
	const parts = [...prefixes(t.requiredMetricPrefixes), Arr.join(prefixes(t.anyOfMetricPrefixes), " or ")]
	return Arr.join(Arr.filter(parts, Str.isNonEmpty), " and ") || "-"
}

/** create_dashboard's templates, from the same definitions the web template gallery lists. */
export const renderTemplatesSection = (): string =>
	Arr.join(
		[
			"# Dashboard templates",
			"",
			"Pass the id as create_dashboard `template`. `service`, `metric_name` and `metric_type` fill the parameters.",
			"A template with metric prefixes draws only what the org sends under them: check list_metrics for the service first.",
			"",
			"| template | Charts | Required | Metric prefixes |",
			"|---|---|---|---|",
			...Arr.map(DASHBOARD_TEMPLATES, (t) => {
				const required = Arr.map(
					Arr.filter(t.parameters, (p) => p.required),
					(p) => (p.key === "service_name" ? "service" : p.key),
				)
				return `| \`${t.id}\` | ${t.description} | ${Arr.join(required, ", ") || "-"} | ${metricPrefixesOf(t)} |`
			}),
			"",
			"`custom` takes `dashboard_json` instead.",
		],
		"\n",
	)

const renderIndex = (): string =>
	`${renderDashboardSchemaIndex()}\n\nAlso \`section: "templates"\`: the create_dashboard templates and what each charts.`

/** The generated markdown opens with its own heading; the doc's title takes its place. */
const splitHeading = (markdown: string): { readonly title: string; readonly body: string } => {
	const [first, ...rest] = Str.split("\n")(markdown)
	return Str.startsWith("#")(first)
		? { title: Str.replace(/^#+\s*/, "")(first), body: Str.trim(Arr.join(rest, "\n")) }
		: { title: "Dashboard widget schema", body: markdown }
}

export function registerDescribeDashboardSchemaTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "Describe Dashboard Schema",
		description:
			"What a dashboard widget can be: panel types, the four data-source kinds, the unit vocabulary, aggregations and group-by tokens, the display config, and (section templates) the create_dashboard templates. Generated from the live schema; read it before authoring or editing widgets rather than working from a remembered example.",
		parameters: Schema.Struct({
			section: P.optionalOneOf(SECTIONS, "Omit for the index plus the panel-type table."),
		}),
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading the dashboard schema"],
		handler: Effect.fn("McpTool.describeDashboardSchema")(function* ({ section }) {
			if (section === undefined) return { markdown: renderIndex() }
			if (section === "templates") return { section, markdown: renderTemplatesSection() }
			return { section, markdown: renderDashboardSchemaSection(section) }
		}),
		render: (output) => {
			const { title, body } = splitHeading(output.markdown)
			return { title, blocks: [doc.text(body)] }
		},
	})
}
