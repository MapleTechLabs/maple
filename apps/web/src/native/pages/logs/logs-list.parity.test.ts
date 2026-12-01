// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/logs` state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/list-<state>.html`, written while it still rendered). Two baselines were updated
// to the native page, each for one reason:
// - `advanced-open`: Foldkit drew the dialog mid-transition (`data-starting-style`); the native
//   page draws it settled open, as the sheet baselines already were.
// - `saved-view`: a server render runs no init Command, so the Views control has not read its list
//   and its trigger reads "Views"; the on-a-view trigger is held to Foldkit in `kit/saved-views.test.ts`.
// `list-loaded-plotted` is the volume strip once its theme resolved, which a server render never
// reaches; the plotted strip is held to Foldkit in `logs/explorer/explorer-ui.parity.test.ts`.
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { FIXTURE_FAILURE } from "@maple/views/logs/fixture-layers"
import { FIXTURE_ERROR_LOG, FIXTURE_WINDOW, fixtureLogs } from "@maple/views/logs/fixtures"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { savedView } from "../../../page/kit/saved-views/test-views"
import { type LogsListFixture, logsListFixtureLayer, logsListFixtureProps } from "./fixtures"
import type { Search } from "./list-search"
import { initialLogsListModel, type LogsListModel, logsListProbe, LogsListPageNoDeps } from "./LogsListPage"

const LOADED: LogsListFixture = { presence: "present" }
const EMPTY: LogsListFixture = {
	list: { logs: [], cursor: null },
	facets: { services: [], severities: [], deploymentEnvs: [], namespaces: [] },
	volume: [],
	presence: "present",
}
const LOADING: LogsListFixture = { list: "never", facets: "never", volume: "never", presence: "never" }

const FILTERED: Search = {
	severities: ["ERROR"],
	services: ["checkout"],
	excludedDeploymentEnvs: ["staging"],
	attrs: ["log:http.route=/api/checkout"],
	whereClause: 'severity = "ERROR" AND service.name = "checkout"',
	columns: ["http.route"],
	search: "declined",
}

const SHEET_LIST: LogsListFixture = {
	...LOADED,
	list: { logs: [FIXTURE_ERROR_LOG, ...fixtureLogs(4, false)], cursor: null },
}

/** The sheet open on the error log, as a click on its row opens it. */
const sheetOpen: LogsListModel = {
	...initialLogsListModel,
	sheetLog: FIXTURE_ERROR_LOG,
	sheetIndex: 0,
	isSheetOpen: true,
	sheetSession: 1,
}

type State = Readonly<{
	name: string
	search: Search
	fixture: LogsListFixture
	pinned?: string
	/** The page's own state at that moment (a sheet or dialog open); its initial state otherwise. */
	model?: LogsListModel
}>

const STATES: ReadonlyArray<State> = [
	{ name: "loading", search: {}, fixture: LOADING },
	{ name: "never-received", search: {}, fixture: { ...LOADING, presence: "absent" } },
	{ name: "loaded", search: {}, fixture: LOADED },
	{ name: "filtered", search: FILTERED, fixture: LOADED },
	{ name: "empty", search: {}, fixture: EMPTY },
	{ name: "empty-search", search: { search: "nomatch", excludedSeverities: ["DEBUG"] }, fixture: EMPTY },
	{ name: "empty-trace", search: { traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }, fixture: EMPTY },
	{
		name: "failed",
		search: {},
		fixture: {
			list: { fail: FIXTURE_FAILURE },
			facets: { fail: FIXTURE_FAILURE },
			volume: { fail: FIXTURE_FAILURE },
		},
	},
	{ name: "facets-failed", search: {}, fixture: { ...LOADED, facets: { fail: FIXTURE_FAILURE } } },
	{ name: "pinned", search: {}, fixture: LOADED, pinned: "shop" },
	{ name: "custom-range", search: { ...FIXTURE_WINDOW }, fixture: LOADED },
	{
		name: "live-paused",
		search: { refresh: 30 },
		fixture: SHEET_LIST,
		model: { ...sheetOpen, isScrolledAway: true },
	},
	...Arr.map(["attributes", "trace", "context", "raw", "infrastructure"], (tab) => ({
		name: `sheet-${tab}`,
		search: {},
		fixture: SHEET_LIST,
		model: { ...sheetOpen, sheetTab: tab },
	})),
	{
		name: "advanced-open",
		search: { whereClause: 'severity = "ERROR"' },
		fixture: LOADED,
		model: {
			...initialLogsListModel,
			isAdvancedOpen: true,
			advancedDraft: 'severity = "ERROR" AND service.name = "checkout"',
		},
	},
	{
		name: "saved-view",
		search: { severities: ["ERROR"], timePreset: "1h" },
		fixture: {
			...LOADED,
			views: [
				savedView("logs", "0a", "Checkout errors", {
					search: { severities: ["ERROR"], timePreset: "1h" },
				}),
			],
		},
	},
]

const nativeHtml = (state: State) =>
	componentHtml(
		state.model === undefined ? LogsListPageNoDeps : logsListProbe(state.model),
		logsListFixtureProps(state.search, state.pinned ?? null),
		logsListFixtureLayer(state.fixture),
	)

// Highlighted JSON is drawn once the highlighter loaded, as the baselines were.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("logs list parity", () => {
	it.each(STATES)("$name", async (state) => {
		await expect(await nativeHtml(state)).toMatchFileSnapshot(`__parity__/list-${state.name}.html`)
	})
})
