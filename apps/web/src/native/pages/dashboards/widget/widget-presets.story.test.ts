// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Preset widgets in the editor: which stay fixed routes, what an edit saves, and what the view says.
import type { PanelType } from "@maple/domain/http"
import { statPresets, tablePresets } from "@maple/web-data/dashboards/widget-presets"
import {
	dataSourceQuerySet,
	dataSourceRouteParams,
	dataSourceTransform,
	makeRawSqlDataSource,
	makeRouteDataSource,
} from "@maple/widgets/dashboard"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { listDataSourceOf } from "../../../../page/dashboards/widget/lowering-list"
import { canApply, editedWidget, previewWidgetOf } from "./data"
import type { WidgetEditorModel } from "./def"
import { WidgetEditorMessage as Msg } from "./messages"
import { boardWith, drawnScene, openedStory, storedOf } from "./widget.testing"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)

const presetBoard = (id: string) => {
	const preset = Option.getOrElse(
		Arr.findFirst([...statPresets, ...tablePresets], (p) => p.id === id),
		() => expect.unreachable(`no preset ${id}`),
	)
	return boardWith(preset.visualization, preset.dataSource, preset.display)
}

type Sender = { readonly model: WidgetEditorModel; send(message: Msg): void }

/** Edits on `s`, an editor opened on `w` of `board`; `savedSource` is what Apply would write now. */
const editsOf = (s: Sender, board: ReturnType<typeof boardWith>) => {
	const widget = storedOf(board, "w")
	const firstQuery = () => s.model.state?.queries[0] ?? expect.unreachable("the editor has query A")
	return {
		widget,
		savedSource: () =>
			editedWidget(widget, s.model.state ?? expect.unreachable("the editor is ready"), null).dataSource,
		typedWhere: (value: string) =>
			s.send(
				Msg.ChangedQuery({
					queryId: firstQuery().id,
					change: { _tag: "SetText", field: "whereClause", value },
				}),
			),
		picked: (panel: PanelType) => s.send(Msg.ClickedPanelType({ panel })),
		/** Group by on, with `field` picked. */
		groupedBy: (field: string) => {
			const query = firstQuery()
			s.send(Msg.ChangedQuery({ queryId: query.id, change: { _tag: "ToggledAddOn", key: "groupBy" } }))
			if (!query.groupBy.includes(field))
				s.send(
					Msg.ChangedQuery({
						queryId: query.id,
						change: { _tag: "SetGroupBy", groupBy: [...query.groupBy, field] },
					}),
				)
		},
	}
}

const editing = (board: ReturnType<typeof boardWith>) =>
	Effect.map(openedStory({ board, widgetId: "w" }), (s) => ({ s, board, ...editsOf(s, board) }))

/** The editor as edited so far, drawn. */
const drawn = (e: { readonly s: Sender; readonly board: ReturnType<typeof boardWith> }) =>
	drawnScene(e.s.model, { board: e.board, widgetId: "w" })

const fixedOf = (model: WidgetEditorModel) => model.state?.queryFixed

describe("preset widgets in the editor", () => {
	it("Total Traces with a filter saves a filtered trace count, not an error rate", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("stat-total-traces"))
				e.typedWhere('service.name = "api"')
				const saved = e.savedSource()
				expect(dataSourceQuerySet(saved)?.queries[0]).toMatchObject({
					dataSource: "traces",
					aggregation: "count",
					whereClause: 'service.name = "api"',
				})
				expect(dataSourceTransform(saved)?.reduceToValue).toEqual({ field: "A", aggregate: "sum" })
			}),
		))

	it("an untouched Total Traces keeps its stored route", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("stat-total-traces"))
				expect(e.savedSource()).toEqual(e.widget.dataSource)
			}),
		))

	it("Total Logs and Root Errors read as their builder queries", () =>
		run(
			Effect.gen(function* () {
				const logs = yield* editing(presetBoard("stat-total-logs"))
				expect(logs.s.model.state?.queries[0]).toMatchObject({
					dataSource: "logs",
					aggregation: "count",
				})
				const rootErrors = yield* editing(presetBoard("stat-root-total-errors"))
				expect(rootErrors.s.model.state?.queries[0]).toMatchObject({
					dataSource: "traces",
					aggregation: "count",
					whereClause: "root_only = true AND has_error = true",
				})
				expect(rootErrors.s.model.state?.statAggregate).toBe("sum")
			}),
		))

	it("Error Rate stays fixed: a mean of bucket rates is not errors over spans", () =>
		run(
			Effect.asVoid(
				Effect.forEach(["stat-error-rate", "stat-root-error-rate"], (id) =>
					Effect.gen(function* () {
						const e = yield* editing(presetBoard(id))
						expect(fixedOf(e.s.model)).toBe(true)
						e.typedWhere('service.name = "api"')
						expect(e.savedSource()).toEqual(e.widget.dataSource)
					}),
				),
			),
		))

	it("a service's P95 latency stays fixed: a mean of bucket percentiles is not the window's", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(
					boardWith(
						"stat",
						makeRouteDataSource(
							"service_overview",
							{ service_name: "checkout" },
							{ reduceToValue: { field: "p95LatencyMs", aggregate: "avg" } },
						),
						{ title: "P95 Latency", unit: "duration_ms" },
					),
				)
				expect(fixedOf(e.s.model)).toBe(true)
				expect(e.savedSource()).toEqual(e.widget.dataSource)
			}),
		))

	it("a raised row limit on a preset table also fetches that many rows", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("table-traces"))
				e.s.send(Msg.ChangedTableLimit({ value: "50" }))
				expect(dataSourceRouteParams(e.savedSource())?.limit).toBe(50)
				e.s.send(Msg.ChangedTableLimit({ value: "2" }))
				expect(dataSourceRouteParams(e.savedSource())?.limit).toBe(
					dataSourceRouteParams(e.widget.dataSource)?.limit,
				)
			}),
		))

	it("Active Services has no builder query: edits keep the stored route", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("stat-total-services"))
				expect(fixedOf(e.s.model)).toBe(true)
				e.typedWhere('service.name = "api"')
				e.s.send(Msg.ChangedTitle({ value: "Services" }))
				expect(e.savedSource()).toEqual(e.widget.dataSource)
			}),
		))

	it("a SQL widget is not a preset: the Builder edits a query and the SQL tab keeps its SQL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const sql =
						"SELECT toStartOfHour(Timestamp) AS bucket, count() AS value FROM traces WHERE OrgId = {orgId:String} GROUP BY bucket"
					const e = yield* editing(
						boardWith("stat", makeRawSqlDataSource({ sql }), { title: "Spans" }),
					)
					e.s.send(Msg.ChangedSourceMode({ mode: "builder" }))
					expect(fixedOf(e.s.model)).toBe(false)
					const view = yield* drawn(e)
					view.expect(text("+ Formula")).toExist()
					view.expect(text("This preset's query can't be edited")).toBeAbsent()
					e.typedWhere('service.name = "api"')
					expect(dataSourceQuerySet(e.savedSource())?.queries[0]).toMatchObject({
						whereClause: 'service.name = "api"',
					})
					e.s.send(Msg.ChangedSourceMode({ mode: "rawSql" }))
					expect(previewWidgetOf(e.s.model, e.widget)?.dataSource).toMatchObject({
						kind: "raw_sql",
						sql,
					})
				}),
			),
		).resolves.toBeUndefined())

	it("a fixed query says it can't be edited instead of showing query A", () =>
		expect(
			run(
				Effect.gen(function* () {
					const view = yield* drawn(yield* editing(presetBoard("table-errors")))
					view.expect(text("This preset's query can't be edited")).toExist()
					// Row limit and aggregate are staged, so a locked preset still needs a way to preview them.
					view.expect(text("Run preview")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a fixed table's row limit reaches the preview once run", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("table-traces"))
				e.s.send(Msg.ChangedTableLimit({ value: "50" })).send(Msg.ClickedRunPreview())
				expect(dataSourceTransform(previewWidgetOf(e.s.model, e.widget)?.dataSource)?.limit).toBe(50)
			}),
		))

	it("a fixed preset switched to a pie edits a builder query that saves once grouped", () =>
		expect(
			run(
				Effect.gen(function* () {
					const e = yield* editing(presetBoard("stat-total-services"))
					e.picked("pie")
					expect(fixedOf(e.s.model)).toBe(false)
					expect(e.s.model.state?.queries[0]?.aggregation).toBe("count")
					expect(canApply(e.s.model)).toBe(false)
					const view = yield* drawn(e)
					view.expect(
						text("This visualization groups data into categories. Add a group-by field"),
					).toExist()
					view.expect(text("+ Query")).toExist()
					view.expect(text("This preset's query can't be edited")).toBeAbsent()
					e.groupedBy("service.name")
					expect(canApply(e.s.model)).toBe(true)
					const saved = e.savedSource()
					expect(dataSourceQuerySet(saved)?.queries[0]).toMatchObject({ aggregation: "count" })
					expect(saved).not.toEqual(e.widget.dataSource)
				}),
			),
		).resolves.toBeUndefined())

	it("a fixed preset switched to a list saves the list's own source", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("stat-total-services"))
				e.picked("list")
				const state = e.s.model.state ?? expect.unreachable("the editor is ready")
				expect(canApply(e.s.model)).toBe(true)
				expect(e.savedSource()).toEqual(listDataSourceOf(state))
			}),
		))

	it("a fixed preset stays fixed as a table, and back from a pie or a previewed list untouched", () =>
		expect(
			run(
				Effect.gen(function* () {
					const table = yield* editing(presetBoard("stat-total-services"))
					table.picked("table")
					expect(fixedOf(table.s.model)).toBe(true)
					expect(dataSourceTransform(table.savedSource())?.reduceToValue).toBeUndefined()
					const pie = yield* editing(presetBoard("stat-total-services"))
					pie.picked("pie")
					pie.picked("stat")
					expect(fixedOf(pie.s.model)).toBe(true)
					// Previewed as a list (its own source), then back: the preview reads the stored route again.
					const e = yield* editing(presetBoard("stat-total-services"))
					e.picked("list")
					e.s.send(Msg.ClickedRunPreview())
					e.picked("stat")
					expect(fixedOf(e.s.model)).toBe(true)
					expect(e.savedSource()).toEqual(e.widget.dataSource)
					expect(previewWidgetOf(e.s.model, e.widget)?.dataSource).toEqual(e.widget.dataSource)
					;(yield* drawn(e)).expect(text("This preset's query can't be edited")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a fixed table switched to a stat edits a builder query instead of keeping rows it can't reduce", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("table-errors"))
				e.picked("stat")
				expect(fixedOf(e.s.model)).toBe(false)
				expect(e.savedSource()).not.toEqual(e.widget.dataSource)
				e.picked("table")
				expect(fixedOf(e.s.model)).toBe(true)
			}),
		))

	it("a fixed table saves its edited row limit and keeps its stored route", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("table-traces"))
				expect(fixedOf(e.s.model)).toBe(true)
				expect(e.savedSource()).toEqual(e.widget.dataSource)
				e.s.send(Msg.ChangedTableLimit({ value: "50" }))
				const saved = e.savedSource()
				expect(dataSourceTransform(saved)?.limit).toBe(50)
				// Still the preset's route, not a builder query.
				expect(saved).toMatchObject({ kind: "route", endpoint: "list_traces" })
			}),
		))

	it("a fixed preset grouped as a pie stays a builder query back as a stat", () =>
		run(
			Effect.gen(function* () {
				const e = yield* editing(presetBoard("stat-total-services"))
				e.picked("pie")
				e.groupedBy("service.name")
				e.picked("stat")
				expect(fixedOf(e.s.model)).toBe(false)
				expect(dataSourceQuerySet(e.savedSource())?.queries[0]).toMatchObject({
					aggregation: "count",
				})
			}),
		))
})
