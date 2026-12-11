// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the preview runs (a fixed endpoint, the board's variables, the editor's own window), what Apply
// writes, and the metric reads.
import { DashboardDocument } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { editedWidget, previewGatesOf, previewWidgetOf, variableRequestsOf } from "./data"
import type { WidgetEditorModel, WidgetEditorProps } from "./def"
import { widgetFixtureProps } from "./fixtures"
import { WidgetEditorMessage as Msg } from "./messages"
import { boardWith, openedStory, storedOf } from "./widget.testing"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const TOTAL_TRACES = {
	kind: "route",
	endpoint: "service_usage",
	transform: { reduceToValue: { field: "totalTraces", aggregate: "sum" } },
}
const TOTAL = boardWith("stat", TOTAL_TRACES, { title: "Total Traces", unit: "number" })

const savedOf = (model: WidgetEditorModel, board: DashboardDocument) =>
	editedWidget(storedOf(board, "w"), model.state ?? expect.unreachable("the editor is ready"), null)

describe("widget editor over a fixed-endpoint widget", () => {
	it("a title-only edit previews and saves the stored endpoint, not the stand-in query", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: TOTAL, widgetId: "w" })
				s.send(Msg.ChangedTitle({ value: "All traces" }))
				expect(previewWidgetOf(s.model, storedOf(TOTAL, "w"))?.dataSource).toEqual(TOTAL_TRACES)
				const saved = savedOf(s.model, TOTAL)
				expect(saved.dataSource).toEqual(TOTAL_TRACES)
				expect(saved.display.title).toBe("All traces")
			}),
		))

	it("an edit run in the preview and then undone previews what Apply saves: the stored endpoint", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: TOTAL, widgetId: "w" })
				s.send(Msg.ClickedPanelType({ panel: "line" }))
					.send(Msg.ClickedRunPreview())
					.send(Msg.ClickedPanelType({ panel: "stat" }))
				expect(previewWidgetOf(s.model, storedOf(TOTAL, "w"))?.dataSource).toEqual(TOTAL_TRACES)
				expect(savedOf(s.model, TOTAL).dataSource).toEqual(TOTAL_TRACES)
			}),
		))

	it("display-only edits reach the preview without Run preview", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: TOTAL, widgetId: "w" })
				s.send(Msg.ChangedTitle({ value: "Traces" }))
					.send(Msg.ChangedUnit({ unit: "percent" }))
					.send(Msg.ClickedAddThreshold())
				const display = previewWidgetOf(s.model, storedOf(TOTAL, "w"))?.display
				expect(display?.title).toBe("Traces")
				expect(display?.unit).toBe("percent")
				expect(display?.thresholds).toHaveLength(1)
			}),
		))
})

const varsBoard = (variables: ReadonlyArray<unknown>) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		...boardWith(
			"chart",
			{
				kind: "query",
				resultShape: "timeseries",
				queries: [
					{
						id: "q",
						name: "Throughput",
						dataSource: "traces",
						aggregation: "count",
						whereClause: 'service.name = "$service"',
					},
				],
			},
			{ title: "Throughput", chartId: "query-builder-area" },
		),
		variables,
	})

const SERVICE_VARIABLE = {
	name: "service",
	type: "custom",
	options: [{ value: "api" }, { value: "web" }],
	defaultValue: "web",
}

/** The preview's request params, as sent, for `props` over `model`. */
const sentParams = (
	props: WidgetEditorProps,
	model: WidgetEditorModel,
	board: DashboardDocument,
	answers: Parameters<typeof previewGatesOf>[3] = null,
) => {
	const gate = previewGatesOf(props, model, previewWidgetOf(model, storedOf(board, "w")), answers).gate
	return gate?._tag === "Request" ? JSON.stringify(gate.request.params) : "none"
}

describe("widget editor variables", () => {
	const props = (search: WidgetEditorProps["search"] = {}): WidgetEditorProps => ({
		...widgetFixtureProps("org_story", { widgetId: "w" }),
		search,
	})

	it("a query reading a variable previews at the variable's default", () =>
		run(
			Effect.gen(function* () {
				const board = varsBoard([SERVICE_VARIABLE])
				const s = yield* openedStory({ board, widgetId: "w" })
				const sent = sentParams(props(), s.model, board)
				expect(sent).toContain("web")
				expect(sent).not.toContain("$service")
			}),
		))

	it("a query reading a variable previews at the board's current selection", () =>
		run(
			Effect.gen(function* () {
				const board = varsBoard([SERVICE_VARIABLE])
				const s = yield* openedStory({ board, widgetId: "w" })
				const sent = sentParams(props({ "var-service": "api" }), s.model, board)
				expect(sent).toContain("api")
				expect(sent).not.toContain("web")
			}),
		))

	it("a query variable's options load before the preview runs", () =>
		run(
			Effect.gen(function* () {
				const board = varsBoard([
					{ name: "service", type: "query", source: { kind: "facet", facet: "service" } },
				])
				const s = yield* openedStory({ board, widgetId: "w" })
				const asked = Arr.findFirst(s.queryInfo, (info) => info.name === "variableOptions")
				expect(Option.getOrUndefined(asked)?.args).toBeDefined()
				expect(sentParams(props(), s.model, board)).toBe("none")
				const [request] = variableRequestsOf(props(), s.model)
				const answers = {
					service: { key: request?.key ?? "", result: Result.succeed(["checkout"]) },
				}
				expect(sentParams(props(), s.model, board, answers)).toContain("checkout")
				s.keepPending("variableOptions")
			}),
		))
})

const RANGE = Schema.decodeSync(DashboardDocument)({
	...boardWith(
		"stat",
		{
			kind: "route",
			endpoint: "errors_summary",
			transform: { reduceToValue: { field: "totalErrors", aggregate: "first" } },
		},
		{ title: "Errors", unit: "number" },
	),
	timeRange: { type: "relative", value: "1h" },
})

const preset = (value: string) => ({ startTime: undefined, endTime: undefined, timePreset: value })

describe("a widget's own time range", () => {
	it("Custom starts from the board's preset as a moving window, and a picked preset replaces it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: RANGE, widgetId: "w" })
				s.send(Msg.ChangedTimeRangeMode({ mode: "custom" }))
				expect(s.model.state?.timeRange).toEqual({ type: "relative", value: "1h" })
				s.send(Msg.PickedWidgetRange({ patch: preset("1d") }))
				expect(s.model.state?.timeRange).toEqual({ type: "relative", value: "1d" })
				expect(savedOf(s.model, RANGE).timeRange).toEqual({ type: "relative", value: "1d" })
			}),
		))

	it("the editor's own range picker previews locally and never writes the board", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: RANGE, widgetId: "w" })
				s.send(Msg.PickedPreviewRange({ patch: preset("7d") })).expectNone()
				expect(s.model.timeRange).toEqual({ type: "relative", value: "7d" })
				expect(s.model.state?.timeRange).toBeNull()
			}),
		))
})

const CPU = boardWith(
	"chart",
	{
		kind: "query",
		resultShape: "timeseries",
		queries: [
			{
				id: "q",
				name: "CPU",
				dataSource: "metrics",
				metricName: "process.cpu.utilization",
				metricType: "gauge",
				aggregation: "avg",
				whereClause: "",
			},
		],
	},
	{ title: "CPU", chartId: "query-builder-line" },
)

describe("widget editor metric reads", () => {
	// Intended difference: the Foldkit editor asked a failed read again on any edit. The query cache
	// keeps a failure until its args change, so the list is asked again on the next search.
	it("a failed metric list is asked again on the next search, and the picked metric's keys are read", () =>
		run(
			Effect.gen(function* () {
				const s = yield* openedStory({ board: CPU, widgetId: "w" })
				const argsOf = (name: string) =>
					Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args
				expect(argsOf("metricKeys")).toMatchObject({
					metrics: [{ metricName: "process.cpu.utilization" }],
				})
				s.keepPending("metricKeys").keepPending("metricUnits")
				s.loadFailed("metricOptions", toLoadFailure("down"))
				s.send(Msg.ChangedMetricSearch({ search: "cpu" }))
				expect(argsOf("metricOptions")).toMatchObject({ search: "cpu" })
				s.keepPending("metricOptions")
			}),
		))
})
