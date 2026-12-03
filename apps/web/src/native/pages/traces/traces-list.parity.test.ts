// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/traces` state's HTML is held to the baseline the Foldkit page drew before it was removed
// (`__parity__/list-<state>.html`, written while it still rendered). Three baselines were updated to
// the native page, each for one reason:
// - `advanced-open`: Foldkit drew the dialog mid-transition (`data-starting-style`), and its own
//   where editor wrapped the textarea in a `contents` div for its Mount; the native page draws the
//   dialog settled open with the shared where field `/logs` uses. The textarea markup is the same.
// - `saved-view`: a server render runs no init Command, so the Views control has not read its list
//   and its trigger reads "Views"; the on-a-view trigger is held to Foldkit in `kit/saved-views.test.ts`.
// - `peek`: the baseline never answered the peek's clock read; the native peek shows the clock.
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { savedView } from "../../model/kit/saved-views/test-views"
import type { TracesSearch } from "../../../route/search"
import {
	EMPTY_PAGE,
	FIXTURE_FACETS,
	FIXTURE_FAILURE,
	FIXTURE_PAGE,
	FIXTURE_WINDOW,
	type TracesListFixture,
	tracesListFixtureLayer,
	tracesListFixtureProps,
} from "./fixtures"
import { initialTracesListModel, type TracesListModel, tracesListProbe } from "./TracesListPage"

type Search = typeof TracesSearch.Type

/** The virtualizer's window over the first `count` rows, as the browser reports it. */
const windowOver = (count: number) => ({
	initialWindow:
		count === 0
			? []
			: Arr.map(Arr.range(0, count - 1), (index) => ({
					index,
					start: index * 44,
					end: (index + 1) * 44,
				})),
})

const LOADED: TracesListFixture = {}
const LOADING: TracesListFixture = { list: "never", facets: "never", presence: "never" }

const FILTERED: Search = {
	services: ["checkout"],
	hasError: true,
	minDurationMs: 100,
	maxDurationMs: 2000,
	excludedHttpMethods: ["OPTIONS"],
	whereClause: 'service.name = "checkout" AND has_error = true',
	rootOnly: true,
}

type State = Readonly<{
	name: string
	search: Search
	fixture: TracesListFixture
	pinned?: string
	/** Rows the virtualizer shows; the full page by default once the list loaded. */
	shown?: number
	model?: Partial<TracesListModel>
}>

const rowsShown = FIXTURE_PAGE.rows.length

const STATES: ReadonlyArray<State> = [
	{ name: "loading", search: {}, fixture: LOADING },
	{ name: "never-received", search: {}, fixture: { ...LOADING, presence: "absent" } },
	{
		name: "presence-unknown-empty",
		search: {},
		fixture: { list: { ok: EMPTY_PAGE }, facets: "never", presence: "never" },
	},
	{ name: "loaded", search: {}, fixture: LOADED, shown: rowsShown },
	{ name: "filtered", search: FILTERED, fixture: LOADED, shown: rowsShown },
	{
		name: "empty",
		search: {},
		fixture: {
			list: { ok: EMPTY_PAGE },
			facets: { ok: { ...FIXTURE_FACETS, services: [], spanNames: [], errorCount: 0 } },
		},
	},
	{
		name: "empty-filtered",
		search: { services: ["nowhere"], excludedServices: ["storefront"] },
		fixture: { list: { ok: EMPTY_PAGE } },
	},
	{
		name: "failed",
		search: {},
		fixture: { list: { fail: FIXTURE_FAILURE }, facets: { fail: FIXTURE_FAILURE } },
	},
	{ name: "facets-failed", search: {}, fixture: { facets: { fail: FIXTURE_FAILURE } }, shown: rowsShown },
	{ name: "pinned", search: {}, fixture: LOADED, pinned: "shop", shown: rowsShown },
	{ name: "custom-range", search: { ...FIXTURE_WINDOW }, fixture: LOADED, shown: rowsShown },
	{
		name: "sorted-duration",
		search: { sortBy: "durationMs", sortDir: "desc" },
		fixture: LOADED,
		shown: rowsShown,
	},
	{
		name: "hidden-noise",
		search: { hideNoise: true },
		fixture: { list: { ok: { ...FIXTURE_PAGE, scannedCount: 12, hiddenCount: 4 } } },
		shown: rowsShown,
	},
	{
		name: "advanced-open",
		search: { whereClause: 'service.name = "checkout"' },
		fixture: LOADED,
		shown: rowsShown,
		model: { isAdvancedOpen: true, advancedDraft: 'service.name = "checkout"' },
	},
	{
		name: "saved-view",
		search: { hasError: true, timePreset: "1h" },
		fixture: {
			views: [
				savedView("traces", "0b", "Failing requests", {
					search: { hasError: true, timePreset: "1h" },
				}),
			],
		},
		shown: rowsShown,
	},
	{
		name: "peek",
		search: { peek: FIXTURE_PAGE.rows[0]?.traceId ?? "", peekRow: "0" },
		fixture: LOADED,
		shown: rowsShown,
	},
]

const listHtml = (state: State) =>
	componentHtml(
		tracesListProbe({
			...initialTracesListModel(state.search),
			...windowOver(state.shown ?? 0),
			...state.model,
		}),
		tracesListFixtureProps(state.search, state.pinned ?? null),
		tracesListFixtureLayer(state.fixture),
	)

// Highlighted code is drawn once the highlighter loaded, as the baselines were.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("traces list parity", () => {
	it.each(STATES)("$name", async (state) => {
		await expect(await listHtml(state)).toMatchFileSnapshot(`__parity__/list-${state.name}.html`)
	})
})
