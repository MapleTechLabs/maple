// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Effect UI explorer pieces against the Foldkit explorer's views (still Local's): the same
// markup for the rail, the volume strip, the stream and the patterns, loading, loaded and failed.
import { Html } from "@effect/ui/html"
import { Array as Arr, Option, Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { HtmlBuilder } from "foldkit/html"
import { beforeAll, describe, expect, it } from "vitest"
import { awaitHighlighter } from "../../lib/highlight"
import { componentHtml, effectUiHtml, firstDifference, foldkitHtml } from "../../parity/render"
import { Effect } from "effect"
import * as LogsExplorer from "../explorer"
import { FIXTURE_FAILURE, LOADED_PAGE, type LogFixtureAnswers, logFixtureLayer } from "../fixture-layers"
import {
	FIXTURE_ATTRIBUTE_KEYS,
	FIXTURE_FACETS,
	FIXTURE_PATTERNS,
	FIXTURE_VOLUME,
	FIXTURE_WINDOW,
} from "../fixtures"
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

const inputOf = (query: LogsQuery, pinnedNamespace: string | null = null): LogsExplorer.Input => ({
	query,
	window: FIXTURE_WINDOW,
	pinnedNamespace,
	timeZone: "UTC",
	scope: "org_parity",
	links: LINKS,
})

const explorerInput = (query: LogsQuery, pinnedNamespace: string | null = null): ExplorerInput => ({
	scope: "org_parity",
	query,
	window: FIXTURE_WINDOW,
	pinnedNamespace,
	timeZone: "UTC",
})

type Answers = Readonly<{ isFailed?: boolean; hasPatterns?: boolean }>

/** The Foldkit explorer with its reads answered as the fixture layer answers them. */
const foldkitModel = (query: LogsQuery, answers: Answers, pinned: string | null = null) => {
	const input = inputOf(query, pinned)
	const base = {
		...LogsExplorer.init({ id: "logs", searchText: query.search }).model,
		hasPatterns: answers.hasPatterns ?? false,
		isSourceRead: true,
	}
	const loaded = LogsExplorer.update(
		LogsExplorer.load(base, input).model,
		LogsExplorer.Message.MountedFilterRail(),
		input,
	).model
	const fail = <A>(value: A) =>
		answers.isFailed === true ? Result.fail(FIXTURE_FAILURE) : Result.succeed(value)
	const messages: ReadonlyArray<LogsExplorer.Message> = [
		...(loaded.firstPage.key === null
			? []
			: [
					LogsExplorer.Message.CompletedFetchFirstPage({
						key: loaded.firstPage.key,
						result: fail(LOADED_PAGE),
					}),
				]),
		...(loaded.patterns.key === null
			? []
			: [
					LogsExplorer.Message.CompletedFetchPatterns({
						key: loaded.patterns.key,
						result: fail(FIXTURE_PATTERNS),
					}),
				]),
		LogsExplorer.Message.CompletedFetchFacets({
			key: loaded.facets.key ?? "",
			result: fail(FIXTURE_FACETS),
		}),
		LogsExplorer.Message.CompletedFetchVolume({
			key: loaded.volume.key ?? "",
			result: fail(FIXTURE_VOLUME),
		}),
		LogsExplorer.Message.CompletedFetchAttributeKeys({
			key: loaded.attributeKeys.key ?? "",
			result: Result.succeed(FIXTURE_ATTRIBUTE_KEYS),
		}),
	]
	return Arr.reduce(messages, loaded, (model, message) => LogsExplorer.update(model, message, input).model)
}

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

const railHtml = (model: LogsExplorer.Model, inputs: LogsExplorer.RailInputs) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "x",
			model,
			view: LogsExplorer.railView,
			viewInputs: inputs,
			toParentMessage: (m) => m,
		}),
	)
const volumeHtml = (model: LogsExplorer.Model, inputs: LogsExplorer.VolumeInputs) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "x",
			model,
			view: LogsExplorer.volumeView,
			viewInputs: inputs,
			toParentMessage: (m) => m,
		}),
	)
const streamHtml = (model: LogsExplorer.Model, inputs: LogsExplorer.StreamInputs) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "x",
			model,
			view: LogsExplorer.streamView,
			viewInputs: inputs,
			toParentMessage: (m) => m,
		}),
	)
const chipsHtml = (model: LogsExplorer.Model, inputs: LogsExplorer.ChipsInputs) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "x",
			model,
			view: LogsExplorer.chipsView,
			viewInputs: inputs,
			toParentMessage: (m) => m,
		}),
	)

const STATES: ReadonlyArray<readonly [string, LogsQuery, Answers]> = [
	["loaded", {}, {}],
	["failed", {}, { isFailed: true }],
	["filtered", { severities: ["ERROR"], columns: ["http.route"], search: "declined" }, {}],
	["patterns", { mode: "patterns" }, { hasPatterns: true }],
	["list with patterns on offer", {}, { hasPatterns: true }],
]

/** The stored baseline of one piece in one state. */
const snapshot = (piece: string, state: string) => `__parity__/${piece}-${state.replaceAll(" ", "-")}.html`

describe("explorer parity", () => {
	it("draws the rail like the Foldkit rail", async () => {
		for (const [name, query, answers] of [...STATES, ["pinned", {}, {}] as const]) {
			const pinned = name === "pinned" ? "shop" : null
			const want = await railHtml(foldkitModel(query, answers, pinned), {
				query,
				pinnedNamespace: pinned,
			})
			const got = await componentHtml(
				LogsRail,
				{
					...explorerInput(query, pinned),
					mainFailure: answers.isFailed === true ? FIXTURE_FAILURE : null,
				},
				logFixtureLayer(fixtureAnswers(answers)),
			)
			expect({ name, diff: firstDifference(want, got) }).toEqual({ name, diff: null })
			await expect(got).toMatchFileSnapshot(snapshot("rail", name))
		}
	})

	it("draws the volume strip like the Foldkit strip, before the theme resolves", async () => {
		for (const [name, query, answers] of STATES) {
			const want = await volumeHtml(foldkitModel(query, answers), {
				timeZone: "UTC",
				canSelectRange: true,
			})
			const got = await componentHtml(
				LogsVolume,
				{ ...explorerInput(query), canSelectRange: true },
				logFixtureLayer(fixtureAnswers(answers)),
			)
			expect({ name, diff: firstDifference(want, got) }).toEqual({ name, diff: null })
			await expect(got).toMatchFileSnapshot(snapshot("volume", name))
		}
	})

	it("draws the stream and the patterns like the Foldkit stream", async () => {
		for (const [name, query, answers] of STATES) {
			const want = await streamHtml(foldkitModel(query, answers), {
				query,
				timeZone: "UTC",
			})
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
			expect({ name, diff: firstDifference(want, got) }).toEqual({ name, diff: null })
			await expect(got).toMatchFileSnapshot(snapshot("stream", name))
		}
	})

	it("draws the filter chips like the Foldkit chips", async () => {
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
			const model = LogsExplorer.init({ id: "logs" }).model
			const want = await chipsHtml(model, { query, pinnedNamespace: pinned })
			const got = await effectUiHtml((h) =>
				LogsFilterChips(h, { query, pinnedNamespace: pinned, onChange: (next) => next }),
			)
			expect(firstDifference(want, got)).toBeNull()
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
	it("draws the plotted strip, on the kit plot frame, like the Foldkit strip once the theme resolved", async () => {
		const query: LogsQuery = {}
		const plotted = LogsExplorer.update(
			foldkitModel(query, {}),
			LogsExplorer.Message.ResolvedThemeColors({ colors: {} }),
			inputOf(query),
		).model
		const want = await volumeHtml(plotted, { timeZone: "UTC", canSelectRange: true })
		const got = await componentHtml(
			PlottedVolume,
			{ ...explorerInput(query), canSelectRange: true },
			logFixtureLayer(),
		)
		expect(firstDifference(want, got)).toBeNull()
		await expect(got).toMatchFileSnapshot(snapshot("volume", "plotted"))
	})
})
