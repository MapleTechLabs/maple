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
// Reports no unit; its name guesses milliseconds.
const WAIT = "queue.wait.duration"
const OPTIONS = [
	{ value: `${DURATION}::histogram`, label: `${DURATION} (histogram)`, isMonotonic: false, unit: "s" },
	{ value: "jvm.gc.pause::histogram", label: "jvm.gc.pause (histogram)", isMonotonic: false, unit: "ms" },
	{ value: `${WAIT}::histogram`, label: `${WAIT} (histogram)`, isMonotonic: false, unit: "" },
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

	it("a duration scale picked in the rail is kept when the metric's unit answers late", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, {}))
				s.keepPending("metricUnits")
				s.send(Msg.ChangedUnit({ unit: "duration_us" }))
				s.loaded("metricUnits", { [`${DURATION}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("duration_us")
				assert.isTrue(isDirty(s.model))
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
				s.send(Msg.PickedMetric({ queryId: "q-a", value: `${WAIT}::histogram` }))
				s.keepPending("metricKeys").keepPending("metricUnits")
				expect(s.model.state?.unit).toBe("duration_ms")
			}),
		))

	it("the picker's page names the unit when the metric's own read found none", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, {}))
				s.loaded("metricUnits", {})
				expect(s.model.state?.unit).toBe("duration_ms")
				s.loaded("metricOptions", { options: OPTIONS, services: [] })
				expect(s.model.metricUnits).toEqual({
					[`${DURATION}::histogram`]: "s",
					"jvm.gc.pause::histogram": "ms",
				})
				expect(s.model.state?.unit).toBe("duration_s")
				assert.isFalse(isDirty(s.model))
			}),
		))

	it("a metric picked before its unit is known takes the unit when its read answers", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, { unit: "duration_s" }), "answered")
				s.keepPending("metricUnits")
				s.send(Msg.PickedMetric({ queryId: "q-a", value: `${WAIT}::histogram` }))
				s.keepPending("metricKeys")
				expect(s.model.state?.unit).toBe("duration_ms")
				// Another service of the metric declares seconds: the page's rows did not hold it.
				s.loaded("metricUnits", { [`${WAIT}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("duration_s")
				assert.isTrue(isDirty(s.model))
			}),
		))

	it("a picked metric's guess follows its answer even when it equals the saved unit", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, { unit: "duration_ms" }), "answered")
				s.keepPending("metricUnits")
				s.send(Msg.PickedMetric({ queryId: "q-a", value: `${WAIT}::histogram` }))
				s.keepPending("metricKeys")
				// The guess is the unit the widget was saved with: the value did not move, its origin did.
				expect(s.model.state?.unit).toBe("duration_ms")
				s.loaded("metricUnits", { [`${WAIT}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("duration_s")
			}),
		))

	it("a unit picked after a metric edit is kept, even when it is what the edit guessed", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, { unit: "duration_s" }), "answered")
				s.keepPending("metricUnits")
				s.send(Msg.PickedMetric({ queryId: "q-a", value: `${WAIT}::histogram` }))
				s.keepPending("metricKeys").keepPending("metricUnits")
				s.send(Msg.PickedSelect({ id: "unit", value: "number" }))
				s.send(Msg.PickedSelect({ id: "unit", value: "duration_ms" }))
				s.loaded("metricUnits", { [`${WAIT}::histogram`]: "s" })
				expect(s.model.state?.unit).toBe("duration_ms")
			}),
		))

	it("a unit picked before the default metric arrives is kept when it fills in", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: boardOn("", {}), widgetId: "w" })
				s.keepPending("metricOptions")
				s.send(Msg.PickedSelect({ id: "unit", value: "bytes" }))
				s.loaded("metricOptions", { options: OPTIONS, services: [] })
				s.keepPending("metricKeys").keepPending("metricUnits")
				expect(s.model.state?.queries[0]).toMatchObject({ metricName: DURATION })
				expect(s.model.state?.unit).toBe("bytes")
			}),
		))

	it("a unit picked before the answer and set back to the reported one leaves nothing unsaved", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened(boardOn(DURATION, {}))
				s.keepPending("metricUnits")
				s.send(Msg.PickedSelect({ id: "unit", value: "number" }))
				s.loaded("metricUnits", { [`${DURATION}::histogram`]: "s" })
				assert.isTrue(isDirty(s.model))
				// The widget as it opened would read seconds too, so seconds is not a change.
				s.send(Msg.PickedSelect({ id: "unit", value: "duration_s" }))
				assert.isFalse(isDirty(s.model))
			}),
		))

	it("the default metric brings its unit, unless the widget was saved with one", () =>
		run(
			Effect.gen(function* () {
				const filled = (display: Readonly<Record<string, unknown>>) =>
					Effect.map(openedStory({ board: boardOn("", display), widgetId: "w" }), (s) => {
						s.loaded("metricOptions", { options: OPTIONS, services: [] })
						s.keepPending("metricKeys").keepPending("metricUnits")
						return s.model.state
					})
				const fresh = yield* filled({})
				expect(fresh?.queries[0]).toMatchObject({ metricName: DURATION })
				expect(fresh?.unit).toBe("duration_s")
				const saved = yield* filled({ unit: "bytes" })
				expect(saved?.queries[0]).toMatchObject({ metricName: DURATION })
				expect(saved?.unit).toBe("bytes")
			}),
		))
})
