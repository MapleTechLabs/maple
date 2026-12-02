// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each `/replays` state's HTML is held to the baseline the Foldkit page drew (`__parity__/list-<state>.html`).
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import type { ReplaysPage } from "../../../page/replays/list/model"
import { sessionRow } from "./fixture-data"
import {
	FIXTURE_FAILURE,
	type ReplaysListFixture,
	replaysListFixtureLayer,
	replaysListFixtureProps,
} from "./fixtures"
import type { ReplaysListQueries } from "./list-derive"
import type { Search } from "./list-search"
import { initialReplaysListModel, replaysListProbe } from "./ReplaysListPage"

const ROWS = [
	sessionRow("a11ce5e55100c0ffee00000000000002", "Maria Garcia"),
	sessionRow("b0b5e55100c0ffee000000000000003"),
]

const page = (rows: ReplaysPage["rows"], cursor?: string): ReplaysPage => ({
	rows,
	hasMore: cursor !== undefined,
	nextCursor: cursor ?? null,
})

type State = Readonly<{
	name: string
	search: Search
	fixture: ReplaysListFixture
	/** Rows the virtualizer shows. */
	shown?: number
	queries?: Partial<ReplaysListQueries>
}>

/** A second page that failed: the list a server render cannot reach, written as the query reports it. */
const NEXT_FAILED: ReplaysListQueries["list"] = AsyncResult.success({
	items: ROWS,
	pages: [page(ROWS, "cursor-1")],
	more: { _tag: "Failed", error: FIXTURE_FAILURE },
})

const STATES: ReadonlyArray<State> = [
	{ name: "loading", search: {}, fixture: { first: "never", presence: "never" } },
	{ name: "loaded", search: {}, fixture: { first: { ok: page(ROWS) } }, shown: 2 },
	{ name: "has-more", search: {}, fixture: { first: { ok: page(ROWS, "cursor-1") } }, shown: 2 },
	{ name: "next-failed", search: {}, fixture: {}, shown: 2, queries: { list: NEXT_FAILED } },
	{ name: "empty-presence-loading", search: {}, fixture: { presence: "never" } },
	{ name: "empty-absent", search: {}, fixture: { presence: "absent" } },
	{ name: "empty-filtered", search: { browser: "Firefox" }, fixture: {} },
	{ name: "failed", search: {}, fixture: { first: { fail: FIXTURE_FAILURE } } },
	{
		name: "facets-failed",
		search: {},
		fixture: { first: { ok: page(ROWS) }, facets: { fail: FIXTURE_FAILURE } },
		shown: 2,
	},
	{ name: "errors-filter", search: { hasErrors: true }, fixture: { first: { ok: page(ROWS) } }, shown: 2 },
	{ name: "group", search: { groupId: "org_acme_1" }, fixture: { first: { ok: page(ROWS) } }, shown: 2 },
]

const windowOver = (count: number) => ({
	rows: Arr.makeBy(count, (index) => ({ index, start: index * 59, end: (index + 1) * 59 })),
	totalSize: count * 59,
	scrollMargin: 0,
})

const listHtml = (state: State) =>
	componentHtml(
		replaysListProbe(
			{ ...initialReplaysListModel(state.search), virtualWindow: windowOver(state.shown ?? 0) },
			state.queries,
		),
		replaysListFixtureProps(state.search),
		replaysListFixtureLayer(state.fixture),
	)

describe("replays list parity", () => {
	it.each(STATES)("$name", async (state) => {
		await expect(await listHtml(state)).toMatchFileSnapshot(`__parity__/list-${state.name}.html`)
	})
})
