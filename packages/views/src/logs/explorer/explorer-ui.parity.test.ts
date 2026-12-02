// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Effect UI explorer pieces held to the HTML the Foldkit explorer drew before it was removed
// (`__parity__/<piece>-<state>.html`): the rail, the volume strip, the stream and the patterns,
// the filter chips, loaded and failed.
import { Html } from "@effect/ui/html"
import { Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "../../lib/highlight"
import { componentHtml, effectUiHtml } from "../../parity/render"
import { Effect } from "effect"
import { FIXTURE_FAILURE, type LogFixtureAnswers, logFixtureLayer } from "../fixture-layers"
import { FIXTURE_VOLUME, FIXTURE_WINDOW } from "../fixtures"
import type { ExplorerInput } from "./input"
import { LogsFilterChips } from "./LogsFilterChips"
import { LogsRail } from "./LogsRail"
import { LogsStreamArea } from "./LogsStreamArea"
import {
	initialVolumeModel,
	LogsVolume,
	LogsVolumeBody,
	LogsVolumeMessage,
	LogsVolumeProps,
} from "./LogsVolume"
import type { LogsQuery } from "./query"

beforeAll(() => Effect.runPromise(awaitHighlighter))

const LINKS = { trace: (traceId: string) => `/traces/${traceId}`, log: Option.none() }

const explorerInput = (query: LogsQuery, pinnedNamespace: string | null = null): ExplorerInput => ({
	scope: "org_parity",
	query,
	window: FIXTURE_WINDOW,
	pinnedNamespace,
	timeZone: "UTC",
})

type Answers = Readonly<{ isFailed?: boolean; hasPatterns?: boolean }>

const fixtureAnswers = (answers: Answers): LogFixtureAnswers =>
	answers.isFailed === true
		? {
				list: { fail: FIXTURE_FAILURE },
				facets: { fail: FIXTURE_FAILURE },
				volume: { fail: FIXTURE_FAILURE },
				patterns: { fail: FIXTURE_FAILURE },
				hasPatterns: answers.hasPatterns,
			}
		: { hasPatterns: answers.hasPatterns }

const STATES: ReadonlyArray<readonly [string, LogsQuery, Answers]> = [
	["loaded", {}, {}],
	["failed", {}, { isFailed: true }],
	["filtered", { severities: ["ERROR"], columns: ["http.route"], search: "declined" }, {}],
	["patterns", { mode: "patterns" }, { hasPatterns: true }],
	["list with patterns on offer", {}, { hasPatterns: true }],
]

/** The stored baseline of one piece in one state. */
const snapshot = (piece: string, state: string) =>
	`__parity__/${piece}-${Str.replaceAll(" ", "-")(state)}.html`

describe("explorer parity", () => {
	it("draws the rail as the Foldkit rail did", async () => {
		for (const [name, query, answers] of [...STATES, ["pinned", {}, {}] as const]) {
			const pinned = name === "pinned" ? "shop" : null
			const got = await componentHtml(
				LogsRail,
				{
					...explorerInput(query, pinned),
					mainFailure: answers.isFailed === true ? FIXTURE_FAILURE : null,
				},
				logFixtureLayer(fixtureAnswers(answers)),
			)
			await expect(got).toMatchFileSnapshot(snapshot("rail", name))
		}
	})

	it("draws the volume strip as the Foldkit strip did, before the theme resolves", async () => {
		for (const [name, query, answers] of STATES) {
			const got = await componentHtml(
				LogsVolume,
				{ ...explorerInput(query), canSelectRange: true },
				logFixtureLayer(fixtureAnswers(answers)),
			)
			await expect(got).toMatchFileSnapshot(snapshot("volume", name))
		}
	})

	it("draws the stream and the patterns as the Foldkit stream did", async () => {
		for (const [name, query, answers] of STATES) {
			const got = await componentHtml(
				LogsStreamArea,
				{
					...explorerInput(query),
					id: "logs",
					links: LINKS,
					selectedIndex: null,
					latestKey: "",
					showsEmpty: false,
				},
				logFixtureLayer(fixtureAnswers(answers)),
			)
			await expect(got).toMatchFileSnapshot(snapshot("stream", name))
		}
	})

	it("draws the filter chips as the Foldkit chips did", async () => {
		for (const [name, query, pinned] of [
			[
				"mixed",
				{
					severities: ["ERROR"],
					excludedServices: ["api"],
					traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
				},
				null,
			],
			["pinned", { namespaces: ["shop"], services: ["checkout"] }, "shop"],
			["none", {}, null],
		] as const) {
			const got = await effectUiHtml((h) =>
				LogsFilterChips(h, { query, pinnedNamespace: pinned, onChange: (next) => next }),
			)
			await expect(got).toMatchFileSnapshot(snapshot("chips", name))
		}
	})
})

/** The strip drawn at a given Model (its theme resolved), over the fixture buckets. */
const PlottedVolume = Html.component({
	name: "PlottedVolumeProbe",
	props: LogsVolumeProps,
	model: Schema.Struct({}),
	message: LogsVolumeMessage,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		LogsVolumeBody(h, { ...initialVolumeModel, themeColors: {} }, h.props, {
			volume: AsyncResult.success(FIXTURE_VOLUME),
		}),
})

describe("volume plot parity", () => {
	it("draws the plotted strip, on the kit plot frame, as the Foldkit strip did once the theme resolved", async () => {
		const query: LogsQuery = {}
		const got = await componentHtml(
			PlottedVolume,
			{ ...explorerInput(query), canSelectRange: true },
			logFixtureLayer(),
		)
		await expect(got).toMatchFileSnapshot(snapshot("volume", "plotted"))
	})
})
