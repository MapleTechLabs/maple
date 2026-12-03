// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Views control on `/metrics`, as the Foldkit `metrics/saved-views.scene.test.ts` drove it.
import { Component, type View } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Scene } from "@effect/ui/testing"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { SavedView } from "../../model/kit/saved-views/model"
import { savedView } from "../../model/kit/saved-views/test-views"
import type { MetricsSearch } from "../../../route/search"
import { Navigate, ShowToast } from "../../app-requests"
import { SavedViewsEvents, SavedViewsNoDeps, SavedViewsProps } from "../../kit/SavedViews"
import { DebouncedSearchInput, DebouncedSearchInputProps } from "@maple/views/kit/DebouncedSearchInput"
import { METRICS_NOW, METRICS_WINDOW, metricsBrowseFixtureProps } from "./fixtures"
import { MetricsBrowsePageNoDeps } from "./MetricsBrowsePage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const DURATION = "http.server.request.duration"

export const HISTOGRAMS = savedView("metrics", "0a", "Histograms", {
	search: { type: "histogram", view: "table", timePreset: "24h" },
})
/** Saved on the metric's own page: it carries the metric. */
export const P99_BY_ROUTE = savedView("metrics", "0b", "Latency by route", {
	search: { agg: "max", groupBy: "http.route", timePreset: "6h" },
	metricName: DURATION,
})

/** `/metrics` on `search`, its window in and its other reads left out. */
const browsing = (search: typeof MetricsSearch.Type) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			MetricsBrowsePageNoDeps,
			metricsBrowseFixtureProps("org_acme", search),
		)
		s.loaded("window", { window: METRICS_WINDOW, nowMs: METRICS_NOW })
		s.keepPending("presence")
			.keepPending("chartRuntime")
			.keepPending("themeColors")
			.keepPending("summary")
			.keepPending(search.view === "table" ? "table" : "catalog")
		return s
	})

/** The props the page hands its Views control. */
export const viewsPropsOf = (s: { readonly view: View.Node<unknown, unknown> }): SavedViewsProps => {
	const child = Scene.children(s.view, SavedViewsNoDeps)[0]
	return Schema.decodeUnknownSync(SavedViewsProps)(child?.props)
}

/** The search box the page draws: its key and the search it starts from. */
const searchBoxOf = (s: { readonly view: View.Node<unknown, unknown> }) => {
	const child = Scene.children(s.view, DebouncedSearchInput)[0]
	return {
		key: child?.key,
		value: Schema.decodeUnknownSync(DebouncedSearchInputProps)(child?.props).value,
	}
}

/** What the control would save, and whether `view` is the page's: its URL is the page's. */
export const isPagesView = (props: SavedViewsProps, view: SavedView) =>
	props.hrefOf(view.state) === props.hrefOf(props.current)

/** The navigations the page asked for, URLs decoded. */
export const navigations = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly name: string; readonly args?: unknown } }>
}) =>
	Arr.flatMap(s.pending, (run) => {
		const args = run.command.args
		return run.command.name === Navigate.key &&
			typeof args === "object" &&
			args !== null &&
			"url" in args &&
			"isReplace" in args
			? [{ url: decodeURIComponent(String(args.url)), isReplace: args.isReplace === true }]
			: []
	})

/** A picked view, as the control reports it with the URL its state opens. */
export const opened = (props: SavedViewsProps, view: SavedView) =>
	SavedViewsEvents.OpenedView({ url: props.hrefOf(view.state), search: view.state.search })

describe("metrics saved views on /metrics", () => {
	it("hands the control the metrics surface and what saving would store: search, type, layout, window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* browsing({
						q: "http",
						type: "histogram",
						view: "table",
						timePreset: "24h",
					})
					const props = viewsPropsOf(s)
					expect(props.surface).toBe("metrics")
					expect(props.current).toEqual({
						search: { q: "http", type: "histogram", view: "table", timePreset: "24h" },
					})
				}),
			),
		).resolves.toBeUndefined())

	it("its URL is a browse view's, and a metric's view opens that metric's page", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* browsing({ type: "histogram", view: "table", timePreset: "24h" })
					const props = viewsPropsOf(s)
					expect(isPagesView(props, HISTOGRAMS)).toBe(true)
					expect(isPagesView(props, P99_BY_ROUTE)).toBe(false)
					s.childEmit(SavedViewsNoDeps, opened(props, P99_BY_ROUTE))
					expect(navigations(s)).toEqual([
						{
							url: `/metrics/${DURATION}?agg=max&groupBy=http.route&timePreset=6h`,
							isReplace: false,
						},
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed menu write is a toast", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* browsing({})
					const toast = {
						type: "error",
						title: "Couldn't update view",
						description: "down",
					} as const
					s.childEmit(SavedViewsNoDeps, SavedViewsEvents.RequestedToast(toast))
					expect(
						Arr.map(
							Arr.filter(s.pending, (run) => run.command.name === ShowToast.key),
							(run) => run.command.args,
						),
					).toEqual([toast])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("opening a view starts a new search box on the view's query, even when it is the current one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const HTTP_HISTOGRAMS = savedView("metrics", "0c", "HTTP histograms", {
						search: { q: "http", type: "histogram" },
					})
					const s = yield* browsing({ q: "http" })
					const before = searchBoxOf(s)
					s.childEmit(SavedViewsNoDeps, opened(viewsPropsOf(s), HTTP_HISTOGRAMS))
					const after = searchBoxOf(s)
					// A new key is a new box: an unsent draft and its pending report go with the old one.
					expect(after.key).not.toBe(before.key)
					expect(after.value).toBe("http")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
