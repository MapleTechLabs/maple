// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/metrics` draws for a catalog: each metric's temporality beside its type.
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import type { MetricsSearch } from "../../route/search"
import { metricTemporalityLabel } from "@maple/views/kit/MetricType"
import { metricRow } from "./fixture-data"
import { METRICS_NOW, METRICS_WINDOW, metricsBrowseFixtureProps } from "./fixtures"
import { MetricsBrowsePageNoDeps } from "./MetricsBrowsePage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
/** An element whose whole text is `value`: a badge, not a line that mentions the word. */
const text = (value: string) => Locator.text(value, { exact: true })

/** A counter on two services that disagree, a delta counter, and two metrics with no temporality. */
const ROWS = [
	metricRow("jobs.processed", "sum", { isMonotonic: true, temporalities: ["cumulative"] }),
	metricRow("jobs.processed", "sum", {
		isMonotonic: true,
		serviceName: "worker",
		temporalities: ["delta"],
	}),
	metricRow("jobs.retried", "sum", { isMonotonic: true, temporalities: ["delta"] }),
	metricRow("jobs.duration", "histogram", { temporalities: ["cumulative"] }),
	metricRow("queue.depth", "gauge"),
	metricRow("legacy.requests", "sum", { isMonotonic: true }),
]

/** `/metrics` on `search` with the catalog rows in and its charts left out. */
const browsing = (search: typeof MetricsSearch.Type) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			MetricsBrowsePageNoDeps,
			metricsBrowseFixtureProps("org_scene", search),
		)
		s.loaded("window", { window: METRICS_WINDOW, nowMs: METRICS_NOW })
		s.keepPending("presence").keepPending("summary")
		// The grid waits for the chart runtime and theme before it draws a card.
		s.loaded("chartRuntime", {}).loaded("themeColors", {})
		if (search.view === "table") s.loaded("table", ROWS)
		else s.loaded("catalog", ROWS).keepPending("sparklines")
		return s
	})

describe("metrics browse view", () => {
	it("a grid card names the temporality in its type's tooltip, and draws no badge that would crowd the name", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* browsing({})
					const titled = (temporalities: ReadonlyArray<"delta" | "cumulative">) => {
						const label = metricTemporalityLabel(temporalities)
						return Locator.attr("title", label === null ? "" : `${label.label}: ${label.title}`)
					}
					// The two services of jobs.processed are one card that names both.
					s.expect(titled(["cumulative", "delta"])).toHaveCount(1)
					s.expect(titled(["delta"])).toHaveCount(1)
					s.expect(titled(["cumulative"])).toHaveCount(1)
					s.expect(text("cumulative")).toBeAbsent()
					s.expect(text("delta")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the table names the temporality of each row", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* browsing({ view: "table" })
					// One row per service: each names its own.
					s.expect(text("cumulative")).toHaveCount(2)
					s.expect(text("delta")).toHaveCount(2)
					s.expect(text("cumulative + delta")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
