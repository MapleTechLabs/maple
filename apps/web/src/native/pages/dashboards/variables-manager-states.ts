/** The variables manager's states, shared by the Foldkit baselines and the native port's parity test. */
import type { DashboardVariableSchema } from "@maple/domain/http"

type Variable = typeof DashboardVariableSchema.Type

export const MANAGER_ID = "dashboard-variables-dialog"

export const VARIABLES: ReadonlyArray<Variable> = [
	{ name: "service", type: "query", source: { kind: "facet", facet: "service" } },
	{
		name: "env",
		label: "Environment",
		type: "custom",
		options: [{ value: "production" }, { value: "staging" }],
		defaultValue: "production",
		includeAll: true,
	},
	{ name: "q", label: "Search", type: "textbox" },
	{
		name: "route",
		type: "query",
		source: { kind: "attribute", scope: "span", attributeKey: "http.route" },
	},
	{ name: "handler", type: "query", source: { kind: "promql", label: "handler", match: 'up{job="api"}' } },
	{
		name: "pod",
		type: "query",
		source: {
			kind: "metric",
			scope: "resource",
			attributeKey: "k8s.pod.name",
			metricNames: ["http.server.duration"],
			metricType: "histogram",
		},
	},
]

/** A state: the saved variables it opens on, then the row it expands (and drafts that replace them). */
export type ManagerCase = Readonly<{
	variables: ReadonlyArray<Variable>
	editing?: number
}>

export const MANAGER_STATES: ReadonlyArray<readonly [string, ManagerCase]> = [
	["empty", { variables: [] }],
	["list", { variables: VARIABLES }],
	["edit-facet", { variables: VARIABLES, editing: 0 }],
	["edit-custom", { variables: VARIABLES, editing: 1 }],
	["edit-textbox", { variables: VARIABLES, editing: 2 }],
	["edit-attribute", { variables: VARIABLES, editing: 3 }],
	["edit-promql", { variables: VARIABLES, editing: 4 }],
	["edit-metric", { variables: VARIABLES, editing: 5 }],
	[
		"duplicate",
		{
			variables: [
				{ name: "env", type: "textbox" },
				{ name: "env", type: "custom", options: [] },
			],
		},
	],
	["invalid-editing", { variables: [{ name: "bad name", type: "textbox" }], editing: 0 }],
]
