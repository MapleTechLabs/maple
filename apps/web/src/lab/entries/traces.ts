import { Component } from "effect/ui"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { defineNativePage } from "../../island"
import {
	EMPTY_FACETS,
	EMPTY_PAGE,
	FIXTURE_FAILURE,
	FIXTURE_TRUNCATED_TRACE,
	FIXTURE_WEEK_WINDOW,
	fixtureRow,
	type TracesListFixture,
	tracesListIslandLayers,
} from "../../pages/traces/fixtures"
import { tracesListPageSpec } from "../../pages/traces/list"
import type { Search } from "../../pages/traces/list-derive"
import {
	initialTracesListModel,
	TracesListPageNoDeps,
	tracesListProbe,
	type TracesListModel,
} from "../../pages/traces/TracesListPage"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/traces?item=<state>&data=worst`: the `/traces` page (Effect UI) inside the real shell, over fixtures.

const ITEMS = [
	"loaded",
	"loading",
	"empty",
	"noise",
	"never-received",
	"failed",
	"rollout",
	"filtered",
	"missing-root",
	"only-rootless",
	"pin-conflict",
	"span-count",
	"genai",
	"too-wide",
	"peek",
	"peek-truncated",
	"advanced",
] as const
type Item = (typeof ITEMS)[number]

/** A queue consumer's trace whose producer never reported: the row is its earliest stored span. */
const rootlessRow = (index: number) =>
	fixtureRow(index, {
		rootless: true,
		services: ["payments-worker"],
		rootSpanName: "payments.retry process",
		rootName: "payments.retry process",
		rootKind: "Consumer",
		rootAttributes: {},
		httpStatusCode: null,
	})

// Two of the first rows have no stored root, so the list shows the marker beside ordinary rows.
const ROWS = Arr.map(Arr.range(1, 60), (i) => (i === 3 || i === 6 ? rootlessRow(i) : fixtureRow(i)))
/** An agent's trace: model calls under one root, one model or several, with or without a cost. */
const genAiRow = (index: number) => {
	const models =
		Num.remainder(index, 4) === 0
			? ["claude-sonnet-4-5", "claude-haiku-4-5", "text-embedding-3-small"]
			: [Num.remainder(index, 2) === 0 ? "gpt-4.1-mini" : "claude-sonnet-4-5"]
	return fixtureRow(index, {
		services: ["support-agent"],
		rootSpanName: "invoke_agent support",
		rootName: "invoke_agent support",
		rootKind: "Internal",
		rootAttributes: {},
		httpStatusCode: null,
		genAi: {
			models,
			llmCalls: Num.sum(index, 1),
			inputTokens: Num.multiply(index, 4_120),
			outputTokens: Num.multiply(index, 386),
			totalTokens: Num.multiply(index, 21_506),
			// A trace whose instrumentation reported no cost leaves the cell empty.
			cost: Num.remainder(index, 5) === 0 ? 0 : Num.multiply(index, 0.0041),
		},
	})
}

// Every third trace ran a model: the list draws Model (with tokens) and Cost and leaves the rest empty.
const GENAI_ROWS = Arr.map(Arr.range(1, 60), (i) => (Num.remainder(i, 3) === 1 ? genAiRow(i) : fixtureRow(i)))
const ROOTLESS_ROWS = Arr.map(Arr.range(1, 12), rootlessRow)

/** A root span name as long as a route can get, and a trace through every service. */
const WORST_ROWS = Arr.map(ROWS, (row, index) =>
	Num.remainder(index, 3) === 0
		? {
				...row,
				rootName: `GET /api/v2/organizations/${Str.repeat(6)("acme-production-eu-")}/checkout`,
				services: ["storefront", "checkout", "payments", "inventory", "notifications"],
			}
		: row,
)

type State = Readonly<{
	search: Search
	fixture: TracesListFixture
	model?: Partial<TracesListModel>
	/** The org's namespace pin; none unless the state is about it. */
	pinnedNamespace?: string
}>

const stateOf = (item: Item, data: LabData): State => {
	const rows = data === "worst" ? WORST_ROWS : ROWS
	const loaded: TracesListFixture = {
		list: { ok: { rows, scannedCount: rows.length, hiddenCount: 3, limit: 100 } },
	}
	switch (item) {
		case "loaded":
			return { search: {}, fixture: loaded }
		case "loading":
			return { search: {}, fixture: { list: "never", facets: "never", presence: "never" } }
		case "empty":
			return { search: { services: ["nowhere"] }, fixture: { list: { ok: EMPTY_PAGE } } }
		// A full page of single-span noise: older traces may follow.
		case "noise":
			return {
				search: {},
				fixture: { list: { ok: { rows: [], scannedCount: 100, hiddenCount: 100, limit: 100 } } },
			}
		case "never-received":
			return { search: {}, fixture: { list: "never", presence: "absent" } }
		case "failed":
			return {
				search: {},
				fixture: { list: { fail: FIXTURE_FAILURE }, facets: { fail: FIXTURE_FAILURE } },
			}
		case "rollout": {
			const params = new URLSearchParams(window.location.search)
			const service = params.get("service") ?? "shop-api"
			const error = params.has("error")
			const samples = Arr.map(Arr.range(1, 12), (i) => {
				const failed = error || i === 2
				return fixtureRow(i, {
					services: [service],
					hasError: failed,
					httpStatusCode: failed ? 504 : 200,
					rootAttributes: failed ? { "error.type": "TimeoutError" } : {},
				})
			})
			return {
				search: {
					services: [service],
					deploymentEnvs: ["production"],
					attributeFilters: error ? [{ key: "error.type", value: "TimeoutError" }] : undefined,
				},
				fixture: {
					list: { ok: { rows: samples, scannedCount: samples.length, hiddenCount: 0, limit: 100 } },
				},
			}
		}
		case "filtered":
			return {
				search: {
					services: ["checkout"],
					hasError: true,
					minDurationMs: 100,
					excludedHttpMethods: ["OPTIONS"],
					whereClause: 'service.name = "checkout" AND has_error = true',
				},
				fixture: loaded,
			}
		case "missing-root":
			return {
				search: { root: "missing", services: ["payments-worker"] },
				fixture: {
					list: {
						ok: {
							rows: ROOTLESS_ROWS,
							scannedCount: ROOTLESS_ROWS.length,
							hiddenCount: 0,
							limit: 100,
						},
					},
					rootCounts: { ok: { stored: 48, missing: 12, unknown: 0 } },
				},
			}
		// The window holds no stored root: the facets are empty and the rail keeps its one filter.
		case "only-rootless":
			return {
				search: {},
				fixture: {
					list: { ok: EMPTY_PAGE },
					facets: { ok: EMPTY_FACETS },
					rootCounts: { ok: { stored: 0, missing: 12, unknown: 0 } },
				},
			}
		// A saved or pasted `root=missing` while the org is pinned to a namespace.
		case "pin-conflict":
			return { search: { root: "missing" }, fixture: loaded, pinnedNamespace: "shop" }
		case "span-count":
			return { search: { minSpanCount: 10, sortBy: "spanCount", sortDir: "desc" }, fixture: loaded }
		case "genai":
			return {
				search: {},
				fixture: {
					list: {
						ok: { rows: GENAI_ROWS, scannedCount: GENAI_ROWS.length, hiddenCount: 0, limit: 100 },
					},
				},
			}
		case "too-wide":
			return {
				search: { root: "missing", timePreset: "7d" },
				fixture: { ...loaded, window: FIXTURE_WEEK_WINDOW },
			}
		case "peek":
			return { search: { peek: rows[0]?.traceId ?? "" }, fixture: loaded }
		case "peek-truncated":
			return {
				search: { peek: rows[0]?.traceId ?? "" },
				fixture: { ...loaded, trace: { hierarchy: { ok: FIXTURE_TRUNCATED_TRACE } } },
			}
		case "advanced":
			return {
				search: { whereClause: 'service.name = "checkout"' },
				fixture: loaded,
				model: { isAdvancedOpen: true, advancedDraft: 'service.name = "checkout" AND ' },
			}
	}
}

export const lab = nativeShellLab("Traces", {
	path: "/lab/traces",
	items: ITEMS,
	route: AppRoute.Traces({ search: {} }),
	orgId: "org_lab_traces",
	page: (item, data) => {
		const state = stateOf(item, data)
		const component =
			state.model === undefined
				? TracesListPageNoDeps
				: tracesListProbe({ ...initialTracesListModel(state.search), ...state.model })
		return defineNativePage(
			"TracesList",
			component.pipe(Component.provide([...tracesListIslandLayers(state.fixture)])),
			{
				...tracesListPageSpec,
				props: (_route, envelope) => ({
					search: state.search,
					...envelope,
					context: {
						...envelope.context,
						pinnedNamespace: state.pinnedNamespace ?? envelope.context.pinnedNamespace,
					},
				}),
			},
		)
	},
})
