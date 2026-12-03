// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit errors hub drew before it was removed
// (`__parity__/hub-<state>.html`, written while both pages rendered the same markup).
// The baselines dropped the row spark's `<title>`: Effect UI's SVG vocabulary has none, so the
// spark keeps only its `aria-label` (the open item in docs/effect-ui-migration.md). Same bars.
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { ErrorsSearch } from "../../../route/search"
import {
	HUB_ENVIRONMENTS,
	HUB_INVESTIGATIONS,
	HUB_ISSUES,
	HUB_ORG,
	HUB_SERVICE_COUNTS,
	HUB_SUMMARY,
	hubIssue,
	hubSpark,
	hubVolume,
	ISSUE_IDS,
	issuePage,
} from "./hub-fixture-wire"
import {
	type HubAnswers,
	hubFixtureLayer,
	hubFixtureProps,
	type HubSeed,
	seededHubPage,
} from "./hub-fixtures"

const FAILURE = toLoadFailure(new Error("The API is down"))
const ANALYST = Policy.grantsOf(["org:analyst"])

type Search = typeof ErrorsSearch.Type
type State = Readonly<{ search?: Search; answers: HubAnswers; seed?: HubSeed; analyst?: boolean }>

const presence = (status: "present" | "absent") => Effect.succeed({ traces: { status, lastSeenMs: null } })
const RAIL: HubSeed = { isFilterRailMounted: true }

/** The rail, presence, totals and investigations in; the list as given. */
const settled = (overrides: HubAnswers = {}): HubAnswers => ({
	presence: presence("present"),
	summary: Effect.succeed(HUB_SUMMARY),
	serviceCounts: Effect.succeed(HUB_SERVICE_COUNTS),
	environments: Effect.succeed(HUB_ENVIRONMENTS),
	investigations: Effect.succeed(HUB_INVESTIGATIONS),
	...overrides,
})

const firstPage =
	(data = HUB_ISSUES, nextCursor: string | null = null, later: HubAnswers["page"] = () => null) =>
	(query: Parameters<NonNullable<HubAnswers["page"]>>[0]) =>
		query.cursor === undefined ? Effect.succeed(issuePage(data, nextCursor)) : later(query)

const loaded = (
	data = HUB_ISSUES,
	nextCursor: string | null = null,
	overrides: HubAnswers = {},
): HubAnswers =>
	settled({
		page: firstPage(data, nextCursor),
		volume: Effect.succeed(hubVolume(data)),
		spark: Effect.succeed(hubSpark(data)),
		...overrides,
	})

const emptyList = (overrides: HubAnswers = {}): HubAnswers => settled({ page: firstPage([]), ...overrides })

const CLOSED_ISSUE = hubIssue(0, { workflow_state: "done" })
const ALERT_ISSUE = hubIssue(0, { kind: "alert", fingerprint_hash: "alert:r1:g" })
const MORE = firstPage(HUB_ISSUES, "cursor_2")

const STATES: ReadonlyArray<readonly [string, State]> = [
	["loading", { answers: {} }],
	["rail-loading", { answers: { presence: presence("present") }, seed: RAIL }],
	["loaded", { answers: loaded(), seed: RAIL }],
	["loaded-analyst", { answers: { ...loaded(), grants: ANALYST }, seed: RAIL, analyst: true }],
	["rows-without-volume", { answers: settled({ page: firstPage() }), seed: RAIL }],
	[
		"summary-failed",
		{
			answers: settled({ summary: Effect.fail(FAILURE), investigations: null, page: firstPage() }),
			seed: RAIL,
		},
	],
	[
		"rail-failed",
		{
			answers: settled({
				serviceCounts: Effect.fail(FAILURE),
				environments: null,
				investigations: null,
				page: firstPage(),
			}),
			seed: RAIL,
		},
	],
	[
		"rail-empty",
		{
			answers: settled({
				serviceCounts: Effect.succeed([]),
				environments: null,
				investigations: null,
				page: firstPage([]),
			}),
			seed: RAIL,
		},
	],
	["failed", { answers: settled({ page: () => Effect.fail(FAILURE) }), seed: RAIL }],
	[
		"ranking-failed",
		{ search: { sort: "volume" }, answers: settled({ ranking: Effect.fail(FAILURE) }), seed: RAIL },
	],
	[
		"sort-volume",
		{
			search: { sort: "volume" },
			answers: loaded(HUB_ISSUES, null, {
				ranking: Effect.succeed(Arr.map(HUB_ISSUES, (issue) => issue.fingerprint_hash)),
			}),
			seed: RAIL,
		},
	],
	["sort-severity", { search: { sort: "severity", view: "all" }, answers: loaded(), seed: RAIL }],
	["closed", { search: { view: "closed" }, answers: loaded([CLOSED_ISSUE]), seed: RAIL }],
	[
		"filtered",
		{
			search: { service: "payment-svc", env: "production", regressed: true },
			answers: loaded(),
			seed: RAIL,
		},
	],
	["kinds", { search: { kind: "alert" }, answers: loaded([ALERT_ISSUE]), seed: RAIL }],
	["paged-more", { answers: loaded(HUB_ISSUES, "cursor_2"), seed: RAIL }],
	[
		"paging-loading",
		{ answers: loaded(HUB_ISSUES, null, { page: MORE }), seed: { ...RAIL, cursors: ["cursor_2"] } },
	],
	[
		"paging-failed",
		{
			answers: loaded(HUB_ISSUES, null, {
				page: firstPage(HUB_ISSUES, "cursor_2", () => Effect.fail(FAILURE)),
			}),
			seed: { ...RAIL, cursors: ["cursor_2"] },
		},
	],
	["empty-open", { answers: emptyList(), seed: RAIL }],
	["empty-all", { search: { view: "all" }, answers: emptyList(), seed: RAIL }],
	["empty-closed", { search: { view: "closed" }, answers: emptyList(), seed: RAIL }],
	["empty-absent", { answers: emptyList({ presence: presence("absent") }), seed: RAIL }],
	[
		"empty-presence-loading",
		{ answers: emptyList({ presence: null, environments: null, investigations: null }), seed: RAIL },
	],
	["empty-search", { search: { q: "timeout" }, answers: emptyList(), seed: RAIL }],
	["empty-search-all", { search: { q: "timeout", view: "all" }, answers: emptyList(), seed: RAIL }],
	["empty-severity", { search: { severity: "critical" }, answers: emptyList(), seed: RAIL }],
	["empty-sidebar", { search: { service: "payment-svc" }, answers: emptyList(), seed: RAIL }],
	[
		"empty-sidebar-all",
		{ search: { service: "payment-svc", view: "all" }, answers: emptyList(), seed: RAIL },
	],
	[
		"empty-severity-sidebar",
		{ search: { service: "payment-svc", severity: "high" }, answers: emptyList(), seed: RAIL },
	],
	["focused", { answers: loaded(), seed: { ...RAIL, focusedId: ISSUE_IDS[1] } }],
	[
		"selected",
		{
			answers: loaded(),
			seed: { ...RAIL, selectedIds: [ISSUE_IDS[0], ISSUE_IDS[1]], selectionAnchor: ISSUE_IDS[1] },
		},
	],
	[
		"selected-one",
		{ answers: loaded(), seed: { ...RAIL, selectedIds: [ISSUE_IDS[2]], selectionAnchor: ISSUE_IDS[2] } },
	],
	["selected-all", { answers: loaded(), seed: { ...RAIL, selectedIds: [...ISSUE_IDS] } }],
	["searching", { answers: loaded(), seed: { ...RAIL, searchDraft: "time", searchGeneration: 1 } }],
	["reloading", { answers: loaded(), seed: { ...RAIL, refreshVersion: 1, isReloading: true } }],
	[
		"picker-severity",
		{ answers: loaded(), seed: { ...RAIL, picker: { issueId: ISSUE_IDS[0], kind: "severity" } } },
	],
	[
		"picker-state",
		{ answers: loaded(), seed: { ...RAIL, picker: { issueId: ISSUE_IDS[1], kind: "state" } } },
	],
]

describe("errors hub parity", () => {
	it.each(STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededHubPage(state.seed ?? {}),
			hubFixtureProps(HUB_ORG, state.search ?? {}, { requiresSession: state.analyst ?? false }),
			hubFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/hub-${name}.html`)
	})
})
