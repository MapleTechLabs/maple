// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { FIXTURE_FAILURE } from "@maple/views/logs/fixture-layers"
import {
	FIXTURE_ERROR_LOG,
	FIXTURE_EVENT_LOG,
	fixtureEventLogs,
	fixtureLogs,
} from "@maple/views/logs/fixtures"
import { defineNativePage } from "../../island"
import { type LogsListFixture, logsListIslandLayers } from "../../pages/logs/fixtures"
import { logsListPageSpec } from "../../pages/logs/list"
import type { Search } from "../../pages/logs/list-search"
import {
	initialLogsListModel,
	type LogsListModel,
	LogsListPageNoDeps,
	logsListProbe,
} from "../../pages/logs/LogsListPage"
import { AppRoute } from "../../route"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/logs-list?item=<state>&data=worst`: the `/logs` page (Effect UI) inside the real shell, over fixtures.

const ITEMS = [
	"loaded",
	"loading",
	"empty",
	"never-received",
	"failed",
	"filtered",
	"severity-floor",
	"events",
	"sheet-event",
	"sheet",
	"sheet-trace",
	"advanced",
	"live-paused",
] as const
type Item = (typeof ITEMS)[number]

/** A body as long as a stack trace, unbroken, for the worst case. */
const WORST_LOGS = Arr.map(fixtureLogs(40), (log, index) =>
	Num.remainder(index, 3) === 0 ? { ...log, body: `${log.body} ${Str.repeat(400)("x")}` } : log,
)

const SHEET_LIST: LogsListFixture = {
	list: { logs: [FIXTURE_ERROR_LOG, ...fixtureLogs(12, false)], cursor: null },
}

const sheetOpen: LogsListModel = {
	...initialLogsListModel,
	sheetLog: FIXTURE_ERROR_LOG,
	sheetIndex: 0,
	isSheetOpen: true,
	sheetSession: 1,
}

/** The events view: every row carries an event name, the first as its detail read returns it. */
const EVENT_LIST: LogsListFixture = {
	list: { logs: [FIXTURE_EVENT_LOG, ...fixtureEventLogs(14)], cursor: null },
}

type State = Readonly<{ search: Search; fixture: LogsListFixture; model?: LogsListModel }>

const stateOf = (item: Item, data: LabData): State => {
	const loaded: LogsListFixture =
		data === "worst"
			? { list: { logs: WORST_LOGS, cursor: "more" } }
			: { list: { logs: fixtureLogs(30), cursor: "more" } }
	switch (item) {
		case "loaded":
			return { search: {}, fixture: loaded }
		case "loading":
			return {
				search: {},
				fixture: { list: "never", facets: "never", volume: "never", presence: "never" },
			}
		case "empty":
			return {
				search: { search: "nomatch" },
				fixture: { list: { logs: [], cursor: null }, volume: [] },
			}
		case "never-received":
			return { search: {}, fixture: { list: "never", volume: "never", presence: "absent" } }
		case "failed":
			return {
				search: {},
				fixture: {
					list: { fail: FIXTURE_FAILURE },
					facets: { fail: FIXTURE_FAILURE },
					volume: { fail: FIXTURE_FAILURE },
				},
			}
		case "filtered":
			return {
				search: {
					severities: ["ERROR"],
					services: ["checkout"],
					whereClause: 'severity = "ERROR" AND service.name = "checkout"',
					columns: ["http.route"],
				},
				fixture: loaded,
			}
		case "severity-floor":
			return { search: { minSeverity: 13, services: ["checkout"] }, fixture: loaded }
		case "events":
			return {
				search: { eventsOnly: true, eventNames: ["checkout.order.placed", "cart.item.added"] },
				fixture: EVENT_LIST,
			}
		case "sheet-event":
			return {
				search: { eventsOnly: true },
				fixture: EVENT_LIST,
				model: { ...sheetOpen, sheetLog: FIXTURE_EVENT_LOG },
			}
		case "sheet":
			return { search: {}, fixture: SHEET_LIST, model: sheetOpen }
		case "sheet-trace":
			return { search: {}, fixture: SHEET_LIST, model: { ...sheetOpen, sheetTab: "trace" } }
		case "advanced":
			return {
				search: { whereClause: 'severity = "ERROR"' },
				fixture: loaded,
				model: { ...initialLogsListModel, isAdvancedOpen: true, advancedDraft: 'severity = "ERROR"' },
			}
		case "live-paused":
			return {
				search: { refresh: 30 },
				fixture: SHEET_LIST,
				model: { ...sheetOpen, isScrolledAway: true },
			}
	}
}

export const lab = nativeShellLab("Logs", {
	path: "/lab/logs-list",
	items: ITEMS,
	route: AppRoute.Logs({ search: {} }),
	orgId: "org_lab_logs",
	page: (item, data) => {
		const state = stateOf(item, data)
		const component = state.model === undefined ? LogsListPageNoDeps : logsListProbe(state.model)
		return defineNativePage(
			"LogsList",
			component.pipe(Component.provide([...logsListIslandLayers(state.fixture)])),
			{ ...logsListPageSpec, props: (_route, envelope) => ({ search: state.search, ...envelope }) },
		)
	},
})
