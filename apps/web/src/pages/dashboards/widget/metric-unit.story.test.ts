// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor's unit follows the unit the picked metric reports, from the picker and from its own read.
import { createQueryDraft, resetQueryForDataSource } from "@maple/query-client/query-builder"
import { makeQueryDataSource } from "@maple/widgets/dashboard"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { editedWidget, isDirty, previewWidgetOf } from "./data"
import { WidgetEditorMessage as Msg } from "./messages"
import { boardWith, openedStory, storedOf } from "./widget.testing"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const metricsQuery = (metricName: string, aggregation: string) => {
	const draft = resetQueryForDataSource(createQueryDraft(0), "metrics")
	return draft.dataSource === "metrics"
		? { ...draft, id: "q-a", metricName, metricType: "histogram" as const, aggregation }
		: draft
}

/** A chart on one histogram, saved with `display` (a unit, or none). */
const boardOn = (metricName: string, display: Readonly<Record<string, unknown>>) =>
	boardWith(
		"chart",
		makeQueryDataSource({ resultShape: "timeseries", queries: [metricsQuery(metricName, "p95")] }),
		{ title: "Latency", chartId: "query-builder-line", ...display },
	)

const DURATION = "http.server.request.duration"
const OPTIONS = [
	{ value: `${DURATION}::histogram`, label: `${DURATION} (histogram)`, isMonotonic: false, unit: "s" },
	{ value: "jvm.gc.pause::histogram", label: "jvm.gc.pause (histogram)", isMonotonic: false, unit: "ms" },
	{ value: "queue.items::gauge", label: "queue.items (gauge)", isMonotonic: false, unit: "" },
]

/** The editor on the board's widget; the picker and the keys stay unanswered unless a test answers them. */
const opened = (board: ReturnType<typeof boardOn>, options: "pending" | "answered" = "pending") =>
	Effect.map(openedStory({ board, widgetId: "w" }), (s) => {
		s.keepPending("metricKeys")
		if (options === "pending") s.keepPending("metricOptions")
		else s.loaded("metricOptions", { options: OPTIONS, services: [] })
		return s
	})

describe("widget editor's unit", () => {
	it("a widget saved with no unit opens on the guess, then takes the unit its metric reports", () =>
		run(
			Effect.gen(function* () {
				const board = boardOn(DURATION, {})
				const s = yield* opened(board)
				// Seconds read as milliseconds: the name is all the editor has before the read answers.
				expect(s.model.state?.unit).toBe("duration_ms")
				s.loaded("metricUnits", { [`${DURATION}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("duration_s")
				assert.isFalse(isDirty(s.model))
				expect(previewWidgetOf(s.model, storedOf(board, "w"))?.display.unit).toBe("duration_s")
			}),
		))

	it("a unit the widget was saved with is never replaced", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, { unit: "duration_ms" }))
				s.loaded("metricUnits", { [`${DURATION}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("duration_ms")
				assert.isFalse(isDirty(s.model))
			}),
		))

	it("a unit picked in the rail is kept when the metric's unit answers late", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, {}))
				s.keepPending("metricUnits")
				s.send(Msg.PickedSelect({ id: "unit", value: "number" }))
				s.loaded("metricUnits", { [`${DURATION}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("number")
			}),
		))

	it("picking a metric sets the unit it reports, and Apply saves that unit", () =>
		run(
			Effect.gen(function* () {
				const board = boardOn(DURATION, { unit: "duration_s" })
				const s = yield* opened(board, "answered")
				s.keepPending("metricUnits")
				s.send(Msg.PickedMetric({ queryId: "q-a", value: "jvm.gc.pause::histogram" }))
				// Another metric: its keys and its unit are read again.
				s.keepPending("metricKeys").keepPending("metricUnits")
				expect(s.model.state?.unit).toBe("duration_ms")
				const state = s.model.state ?? expect.unreachable("the editor is ready")
				expect(
					editedWidget(storedOf(board, "w"), state, null, s.model.metricUnits).display.unit,
				).toBe("duration_ms")
				// A count of the same histogram is not a duration.
				s.send(
					Msg.ChangedQuery({
						queryId: "q-a",
						change: { _tag: "SetAggregation", aggregation: "count" },
					}),
				)
				expect(s.model.state?.unit).toBe("number")
			}),
		))

	it("a metric that reports no unit falls back to its name", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, { unit: "duration_s" }), "answered")
				s.keepPending("metricUnits")
				s.send(Msg.PickedMetric({ queryId: "q-a", value: "queue.items::gauge" }))
				s.keepPending("metricKeys").keepPending("metricUnits")
				expect(s.model.state?.unit).toBe("number")
			}),
		))
})
