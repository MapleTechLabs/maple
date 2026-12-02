// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit product analytics page drew before it was
// removed (`__parity__/<state>.html`, written while both pages rendered the same markup).
import * as Chart from "@maple/views/charts/chart"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, Schema } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { describe, expect, it } from "vitest"
import { draftFromFunnelStep } from "../dashboards/widget/funnel-filters"
import { pathsOf, type Search } from "./definition"
import { FIXTURE_WINDOW } from "./fixture-data"
import { isThisWindow, productAnalyticsFixtureLayer, productAnalyticsFixtureProps } from "./fixtures"
import { pageViewHtml } from "./page-view-html"
import { PARITY_STATES, type ParityAnswers, type ParityLocal, type Slot } from "./parity-states"
import type { PageData } from "./Parts"
import { ProductAnalyticsPageNoDeps } from "./ProductAnalyticsPage"
import { AttributeKeyRow, Breakdowns, EventRow, FunnelGroupRow, FunnelRow, PageRow, PathsRow } from "./rows"

const failure: LoadFailure = toLoadFailure(new Error("The warehouse is down"))

const SCHEMAS = {
	breakdowns: Breakdowns,
	events: Schema.Array(EventRow),
	previousEvents: Schema.Array(EventRow),
	funnel: Schema.Array(FunnelRow),
	previousFunnel: Schema.Array(FunnelRow),
	funnelBreakdown: Schema.Array(FunnelGroupRow),
	attributeKeys: Schema.Array(AttributeKeyRow),
	userPropertyKeys: Schema.Array(AttributeKeyRow),
	groupPropertyKeys: Schema.Array(AttributeKeyRow),
	pages: Schema.Array(PageRow),
	paths: Schema.Array(PathsRow),
} as const

type Rows<S extends Slot> = (typeof SCHEMAS)[S]["Type"]

const answerOf = (answers: ParityAnswers, slot: Slot) =>
	Option.map(
		Arr.findFirst(answers, ([name]) => name === slot),
		([, value]) => value,
	)

/** A slot's read: its rows decoded, failed, or (left out) never answered. */
const readOf =
	(answers: ParityAnswers) =>
	<S extends Slot>(slot: S): Effect.Effect<Rows<S>, LoadFailure> =>
		Option.match(answerOf(answers, slot), {
			onNone: () => Effect.never,
			onSome: (value) =>
				value === "failed"
					? Effect.fail(failure)
					: Effect.orDie(Schema.decodeUnknownEffect(SCHEMAS[slot])(value)),
		})

const nativeHtml = (search: Search, answers: ParityAnswers) => {
	const read = readOf(answers)
	return componentHtml(
		ProductAnalyticsPageNoDeps,
		productAnalyticsFixtureProps("org_parity", search),
		productAnalyticsFixtureLayer({
			breakdowns: () => read("breakdowns"),
			events: (args) => read(isThisWindow(args) ? "events" : "previousEvents"),
			funnel: (args) => read(isThisWindow(args) ? "funnel" : "previousFunnel"),
			funnelBreakdown: () => read("funnelBreakdown"),
			attributeKeys: ({ scope }) =>
				read(
					scope === "user"
						? "userPropertyKeys"
						: scope === "group"
							? "groupPropertyKeys"
							: "attributeKeys",
				),
			pages: () => read("pages"),
			paths: () => read("paths"),
		}),
	)
}

/** A slot as the page shows it once its read settled: answered, failed, or still loading. */
const dataOf = <S extends Slot>(answers: ParityAnswers, slot: S): AsyncData.AsyncData<Rows<S>, LoadFailure> =>
	Option.match(answerOf(answers, slot), {
		onNone: () => AsyncData.Loading(),
		onSome: (value) =>
			value === "failed"
				? AsyncData.Failure({ error: failure })
				: AsyncData.Success({ data: Schema.decodeUnknownSync(SCHEMAS[slot])(value) }),
	})

/**
 * A state with the Events tab's own controls set (its typed filter, its kind): drawn through the
 * page's view, since a server render shows the page as it mounts.
 */
const localHtml = (search: Search, answers: ParityAnswers, local: ParityLocal) => {
	const data: PageData = {
		breakdowns: dataOf(answers, "breakdowns"),
		events: dataOf(answers, "events"),
		previousEvents: dataOf(answers, "previousEvents"),
		funnel: dataOf(answers, "funnel"),
		previousFunnel: dataOf(answers, "previousFunnel"),
		funnelBreakdown: dataOf(answers, "funnelBreakdown"),
		attributeKeys: dataOf(answers, "attributeKeys"),
		userPropertyKeys: dataOf(answers, "userPropertyKeys"),
		groupPropertyKeys: dataOf(answers, "groupPropertyKeys"),
		pages: dataOf(answers, "pages"),
		paths: dataOf(answers, "paths"),
	}
	return pageViewHtml(
		{
			search,
			steps: Arr.map(search.steps ?? [], draftFromFunnelStep),
			anchor: pathsOf(search).anchor,
			showsStepFilters: false,
			draftsVersion: 0,
			eventsQuery: local.query ?? "",
			eventsKind: local.kind ?? "all",
			failedFavicons: [],
			filterSections: initFilterSections(),
			chart: Chart.init(),
			isReloading: false,
			data,
		},
		FIXTURE_WINDOW,
	)
}

describe("product analytics parity", () => {
	it.each(PARITY_STATES)("draws %s", async (name, search, answers, local) => {
		const isLocal = local.query !== undefined || local.kind !== undefined
		const html = await (isLocal ? localHtml(search, answers, local) : nativeHtml(search, answers))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
