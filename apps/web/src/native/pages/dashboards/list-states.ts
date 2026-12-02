/** The dashboards list's states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import * as Policy from "@maple/domain/policy"
import { NOW } from "../../../page/kit/alert-test-rows"
import type { DashboardsSearch } from "../../../route/search"
import type { ListDashboard } from "../../../page/dashboards/list/model"

export const LIST_NOW = NOW

export const ENGINEER = Policy.grantsOf(["org:engineer"])
/** A custom role that reads telemetry but may not edit dashboards (every built-in role may). */
export const READER: ReadonlyArray<Policy.Permission> = ["telemetry:read"]

const dashboard = (
	id: string,
	name: string,
	fields: Partial<ListDashboard> & Pick<ListDashboard, "updatedAt">,
): ListDashboard => ({
	id,
	name,
	description: null,
	tags: [],
	widgetCount: 8,
	readsShort: "Traces · Errors",
	readsFull: "Traces · Errors · Logs",
	glyph: "PulseIcon",
	createdAt: "2026-08-01T12:00:00.000Z",
	...fields,
})

/** Starred, tagged, empty, unnamed and described rows, newest-updated first. */
export const LIST_DASHBOARDS: ReadonlyArray<ListDashboard> = [
	dashboard("dash_platform", "Platform overview", {
		description: "Cross-service health.",
		tags: ["platform", "slo"],
		updatedAt: "2026-10-01T11:40:00.000Z",
	}),
	dashboard("dash_payment", "Payment service health", {
		description: "Capture latency and declines.",
		tags: ["payments"],
		widgetCount: 12,
		updatedAt: "2026-09-30T09:00:00.000Z",
	}),
	dashboard("dash_logs", "Ingest logs", {
		glyph: "TextWrapIcon",
		readsShort: "Logs",
		readsFull: "Logs",
		widgetCount: 3,
		updatedAt: "2026-09-25T12:00:00.000Z",
	}),
	dashboard("dash_blank", "", {
		widgetCount: 0,
		glyph: "GridIcon",
		readsShort: "",
		readsFull: "",
		createdAt: "2026-09-20T12:00:00.000Z",
		updatedAt: "2026-09-20T12:00:00.000Z",
	}),
	dashboard("dash_sql", "Warehouse spend", {
		glyph: "CodeIcon",
		readsShort: "Raw SQL",
		readsFull: "Raw SQL",
		tags: ["cost", "platform"],
		updatedAt: "2026-06-14T12:00:00.000Z",
	}),
]

type Search = typeof DashboardsSearch.Type

export type ListCase = Readonly<{
	/** The live rows; absent while live sync has not answered. */
	live?: ReadonlyArray<ListDashboard>
	/** The HTTP snapshot read while live sync is down. */
	fallback?: { readonly ok: ReadonlyArray<ListDashboard> } | "failed"
	grants?: ReadonlyArray<Policy.Permission>
	search?: Search
	favorites?: ReadonlyArray<string>
	/** A failed write turned the list read-only. */
	persistenceError?: string
	/** The delete dialog open on the first row, and whether its delete runs. */
	deleting?: { readonly pending: boolean }
	/** The Grafana import report open. */
	importReport?: boolean
	/** The tag editor open on the first row. */
	editingTags?: boolean
	/** J / K put the keyboard focus on this row. */
	focusedId?: string
}>

const ROWS = { live: LIST_DASHBOARDS, favorites: ["dash_payment"] } as const

export const IMPORT_REPORT = {
	id: "dash_imported",
	name: "Node exporter",
	warnings: ["Panel “CPU” uses a heatmap: drawn as a line chart", "Variable $job was dropped"],
	panels: 12,
	converted: 10,
}

export const LIST_STATES: ReadonlyArray<readonly [string, ListCase]> = [
	["loading", {}],
	["failed", { fallback: "failed" }],
	["degraded", { fallback: { ok: LIST_DASHBOARDS } }],
	["empty", { live: [] }],
	["empty-reader", { live: [], grants: READER }],
	["rows", ROWS],
	["rows-reader", { ...ROWS, grants: READER }],
	["no-favorites", { live: LIST_DASHBOARDS }],
	["read-only", { ...ROWS, persistenceError: "Failed to fetch" }],
	["read-only-rejected", { ...ROWS, persistenceError: "The dashboard store is unavailable." }],
	["searched", { ...ROWS, search: { q: "health" } }],
	["search-miss", { ...ROWS, search: { q: "zzz" } }],
	["tags", { ...ROWS, search: { tags: ["platform"] } }],
	["tags-miss", { ...ROWS, search: { tags: ["payments", "cost"] } }],
	["favorites-scope", { ...ROWS, search: { scope: "favorites" } }],
	["favorites-none", { live: LIST_DASHBOARDS, search: { scope: "favorites" } }],
	["sort-name", { ...ROWS, search: { sort: "name-asc" } }],
	["sort-widgets", { ...ROWS, search: { sort: "widgets" } }],
	["focused", { ...ROWS, focusedId: "dash_logs" }],
	["delete-open", { ...ROWS, deleting: { pending: false } }],
	["delete-pending", { ...ROWS, deleting: { pending: true } }],
	["import-report", { ...ROWS, importReport: true }],
	["tag-editor", { ...ROWS, editingTags: true }],
]
