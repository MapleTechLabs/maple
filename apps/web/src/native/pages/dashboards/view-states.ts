/** The dashboard view's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import { toEpochMs } from "@maple/ui/lib/time-format"
import { DashboardDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Schema } from "effect"
import type { DashboardSearch } from "../../../route/search"

export const VIEW_NOW = toEpochMs("2026-10-01T12:00:00Z")
export const VIEW_ORG = "org_parity"

export const EDITOR = Policy.grantsOf(["org:engineer"])
/** A custom role that reads telemetry but may not edit dashboards. */
export const READER: ReadonlyArray<Policy.Permission> = ["telemetry:read"]

/** Where a fixture widget sits: a group tab, if any. */
type WidgetPlacement = Readonly<{ sectionId?: string; tabId?: string }>

const at = (x: number, y: number, w: number, h: number) => ({ layout: { x, y, w, h } })

const statWidget = (id: string, title: string, field: string, x: number, extra?: WidgetPlacement) => ({
	id,
	visualization: "stat",
	dataSource: {
		kind: "route",
		endpoint: "errors_summary",
		transform: { reduceToValue: { field, aggregate: "first" } },
	},
	display: { title, unit: "number" },
	...at(x, 0, 3, 2),
	...extra,
})

const markdownWidget = (id: string, x: number, y: number, extra?: WidgetPlacement) => ({
	id,
	visualization: "markdown",
	dataSource: { kind: "static" },
	display: { title: "Runbook", markdown: { content: "## On call\n\nPage **#platform** first." } },
	...at(x, y, 6, 3),
	...extra,
})

const tableWidget = (id: string, x: number, y: number, extra?: WidgetPlacement) => ({
	id,
	visualization: "table",
	dataSource: { kind: "route", endpoint: "service_overview" },
	display: {
		title: "Services",
		columns: [
			{ field: "serviceName", header: "Service" },
			{ field: "throughput", header: "Throughput", unit: "number" },
		],
	},
	...at(x, y, 6, 4),
	...extra,
})

const base = {
	timeRange: { type: "relative", value: "6h" },
	createdAt: "2026-09-19T12:00:00.000Z",
	updatedAt: "2026-09-28T12:00:00.000Z",
	schemaVersion: 3,
}

const decode = Schema.decodeUnknownSync(DashboardDocument)

export const BOARD = decode({
	...base,
	id: "dash_platform",
	name: "Platform overview",
	description: "Cross-service health.",
	tags: ["platform", "slo"],
	widgets: [
		statWidget("total-errors", "Total errors", "totalErrors", 0),
		statWidget("error-rate", "Error rate", "errorRate", 3),
		tableWidget("services", 0, 2),
		markdownWidget("runbook", 6, 2),
	],
})

export const BLANK = decode({ ...base, id: "dash_platform", name: "", widgets: [] })

export const GROUPED = decode({
	...base,
	id: "dash_platform",
	name: "Grouped",
	widgets: [
		statWidget("root", "Root", "totalErrors", 0),
		statWidget("in-a", "In A", "errorRate", 0, { sectionId: "s1", tabId: "a" }),
		markdownWidget("in-b", 0, 0, { sectionId: "s1", tabId: "b" }),
	],
	sections: [
		{
			id: "s1",
			title: "Latency",
			tabs: [
				{ id: "a", title: "Overview" },
				{ id: "b", title: "Breakdown" },
			],
		},
		{ id: "s2", title: "Errors", tabs: [{ id: "c", title: "Errors" }] },
	],
})

export const WITH_VARIABLES = decode({
	...base,
	id: "dash_platform",
	name: "Per service",
	variables: [
		{
			name: "env",
			label: "Environment",
			type: "custom",
			options: [{ value: "prod" }, { value: "staging" }],
			defaultValue: "prod",
		},
		{ name: "q", label: "Search", type: "textbox" },
	],
	widgets: [markdownWidget("runbook", 0, 0)],
})

export const IMPORTED = decode({
	...base,
	id: "dash_platform",
	name: "Node exporter",
	importReport: {
		source: "grafana",
		items: ["Panel “CPU” uses a heatmap: drawn as a line chart", "Variable $job was dropped"],
	},
	widgets: [markdownWidget("runbook", 0, 0)],
})

/** What each widget's request answers, by widget id. */
export const RESPONSES = {
	"total-errors": { data: [{ totalErrors: 1284, errorRate: 0.042 }] },
	"error-rate": { data: [{ totalErrors: 1284, errorRate: 0.042 }] },
	root: { data: [{ totalErrors: 7 }] },
	"in-a": { data: [{ errorRate: 0.5 }] },
	services: {
		data: [
			{ serviceName: "checkout", throughput: 120 },
			{ serviceName: "search", throughput: 48 },
		],
	},
} satisfies Readonly<Record<string, unknown>>

type Search = typeof DashboardSearch.Type

export type ViewCase = Readonly<{
	/** The live board; absent while live sync has not answered, `null` for a missing row. */
	document?: DashboardDocument | null
	/** The HTTP snapshot: drawn read-only, or why it failed. */
	snapshot?: "shown" | "failed"
	grants?: ReadonlyArray<Policy.Permission>
	search?: Search
	/** Tiles revealed and answered (otherwise revealed and still loading). */
	answered?: boolean
	/** A widget whose request failed, by id. */
	failedWidget?: string
	persistenceError?: string
	isImportReportOpen?: boolean
	titleDraft?: string
	/** The open widget menu, by widget id. */
	widgetMenu?: string
	isMoreMenuOpen?: boolean
	isPickerOpen?: boolean
	isTagEditorOpen?: boolean
	isShareOpen?: boolean
}>

const LOADED = { document: BOARD, answered: true } as const
const EDIT = { mode: "edit" } as const

export const VIEW_STATES: ReadonlyArray<readonly [string, ViewCase]> = [
	["loading", {}],
	["failed", { snapshot: "failed" }],
	["missing", { document: null }],
	["blank", { document: BLANK }],
	["blank-reader", { document: BLANK, grants: READER }],
	["tiles-loading", { document: BOARD }],
	["loaded", LOADED],
	["loaded-reader", { ...LOADED, grants: READER }],
	["tile-failed", { ...LOADED, failedWidget: "services" }],
	["edit", { ...LOADED, search: EDIT }],
	["edit-reader", { ...LOADED, search: EDIT, grants: READER }],
	["degraded", { ...LOADED, snapshot: "shown" }],
	["read-only", { ...LOADED, search: EDIT, persistenceError: "Failed to fetch" }],
	["renaming", { ...LOADED, search: EDIT, titleDraft: "Platform" }],
	["widget-menu", { ...LOADED, widgetMenu: "services" }],
	["widget-menu-edit", { ...LOADED, search: EDIT, widgetMenu: "services" }],
	["more-menu", { ...LOADED, isMoreMenuOpen: true }],
	["picker", { ...LOADED, search: EDIT, isPickerOpen: true }],
	["tag-editor", { ...LOADED, isTagEditorOpen: true }],
	["share", { ...LOADED, isShareOpen: true }],
	["grouped", { document: GROUPED, answered: true }],
	["grouped-edit", { document: GROUPED, answered: true, search: EDIT }],
	["grouped-collapsed", { document: GROUPED, answered: true, search: { collapsed: "s1" } }],
	["grouped-tab", { document: GROUPED, answered: true, search: { tab: "s1:b" } }],
	["variables", { document: WITH_VARIABLES, answered: true }],
	["variables-picked", { document: WITH_VARIABLES, answered: true, search: { "var-env": "staging" } }],
	["imported", { document: IMPORTED, answered: true }],
	["imported-open", { document: IMPORTED, answered: true, isImportReportOpen: true }],
	["relative-range", { ...LOADED, search: { range: "24h" } }],
	["refresh-on", { ...LOADED, search: { refresh: "30" } }],
]
