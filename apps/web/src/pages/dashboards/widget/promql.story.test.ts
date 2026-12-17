// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The editor over a PromQL line chart: the tab it opens on, the preview it asks for, the parser's
// message under the query, the autocomplete, and what Apply writes.
import { DashboardDocument, DashboardWidgetSchema } from "@maple/domain/http"
import { Component } from "effect/ui"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Result, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { isDirty, previewGatesOf, previewWidgetOf } from "./data"
import type { WidgetEditorModel } from "./def"
import { widgetFixtureProps } from "./fixtures"
import {
	DelayPromqlParse,
	FetchPromqlDiscovery,
	FocusCaret,
	ReadPromqlCaret,
	SaveDashboardWidget,
	WidgetEditorMessage as Msg,
} from "./messages"
import { drawnScene, openedStory, storedOf } from "./widget.testing"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)

const QUERY = 'sum by (job) (rate(http_requests_total{env=~"$env"}[$__rate_interval]))'

const boardOf = (widget: unknown) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name: "Prometheus",
		timeRange: { type: "relative", value: "1h" },
		widgets: [widget],
		variables: [
			{
				name: "env",
				type: "custom",
				options: [{ value: "prod" }, { value: "staging" }],
				defaultValue: "prod",
			},
		],
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

const BOARD = boardOf({
	id: "rate",
	visualization: "chart",
	dataSource: { kind: "promql", query: QUERY, legendFormat: "{{job}}", displayType: "line" },
	display: { title: "Request rate", chartId: "query-builder-line" },
	layout: { x: 0, y: 0, w: 6, h: 4 },
})

type Opened = Effect.Success<ReturnType<typeof openedStory>>

const opened = (board = BOARD, widgetId = "rate") => openedStory({ board, widgetId })

const names = (s: Opened) => Arr.map(s.pending, ({ command }) => command.name)

const ArgsOf = Schema.Struct({
	seq: Schema.optionalKey(Schema.Number),
	key: Schema.optionalKey(Schema.String),
	label: Schema.optionalKey(Schema.String),
	match: Schema.optionalKey(Schema.String),
})
const argsOf = (args: unknown): typeof ArgsOf.Type =>
	Option.getOrElse(Schema.decodeUnknownOption(ArgsOf)(args), () => ({}))

/** The discovery reads pending, as `{ key, label, match }`. */
const discoveries = (s: Opened) =>
	Arr.filterMap(s.pending, ({ command }) => {
		if (command.name !== FetchPromqlDiscovery.key) return Result.failVoid
		const { key, label, match } = argsOf(command.args)
		return Result.succeed({
			key,
			label,
			...Option.match(Option.fromUndefinedOr(match), {
				onNone: () => undefined,
				onSome: (match) => ({ match }),
			}),
		})
	})

/** Sends each message, leaving what is still running (pauses, reads) pending. */
const sent = (s: Opened, ...messages: ReadonlyArray<Msg>) => {
	Arr.forEach(messages, (message) => {
		Arr.forEach(s.pending, ({ command }) => s.keepPending(command))
		s.send(message)
	})
	return s
}

/** Typing `value`, with the caret read back at `caret` (the list opens). */
const typed = (s: Opened, value: string, caret: number) =>
	sent(s, Msg.ChangedPromql({ value })).resolve(ReadPromqlCaret, Msg.GotPromqlCaret({ caret, opens: true }))

/** The typing pause after the latest edit runs out: the query is parsed. */
const paused = (s: Opened) => {
	const seq = s.model.promql?.parseSeq ?? 0
	return s.resolve(DelayPromqlParse.make({ seq }), Msg.ElapsedPromqlParseDelay({ seq }))
}

const discovered = (s: Opened, key: string, values: ReadonlyArray<string>) =>
	s.resolve(
		FetchPromqlDiscovery,
		Msg.CompletedFetchPromqlDiscovery({ key, result: Result.succeed(values) }),
	)

/** Settles what is still running: stale pauses parse nothing, unanswered reads answer empty. */
const settled = (s: Opened): void => {
	const next = s.pending[0]
	if (next === undefined) return
	const { seq = 0, key = "" } = argsOf(next.command.args)
	const name = next.command.name
	if (name === "widgetEditor/DelayPromqlParse")
		s.resolve(DelayPromqlParse.make({ seq }), Msg.ElapsedPromqlParseDelay({ seq }))
	else if (name === "widgetEditor/FetchPromqlDiscovery")
		s.resolve(
			FetchPromqlDiscovery,
			Msg.CompletedFetchPromqlDiscovery({ key, result: Result.succeed([]) }),
		)
	else if (name === "widgetEditor/ReadPromqlCaret")
		s.resolve(ReadPromqlCaret, Msg.GotPromqlCaret({ caret: 0, opens: false }))
	else s.resolve(FocusCaret, Component.noop)
	settled(s)
}

const gateOf = (model: WidgetEditorModel, board = BOARD, widgetId = "rate") =>
	previewGatesOf(
		widgetFixtureProps("org_story", { widgetId }),
		model,
		previewWidgetOf(model, storedOf(board, widgetId)),
		null,
	).gate

const decodeSave = Schema.decodeUnknownOption(Schema.Struct({ widget: DashboardWidgetSchema }))

/** Apply's write, settled as saved. */
const appliedWidget = (s: Opened) => {
	sent(s, Msg.ClickedApply())
	const save = Arr.findFirst(
		s.pending,
		({ command }) => command.name === "widgetEditor/SaveDashboardWidget",
	)
	const widget = Option.getOrNull(Option.flatMap(save, ({ command }) => decodeSave(command.args)))?.widget
	s.resolve(SaveDashboardWidget, Msg.CompletedSave({ error: null })).resolve(Navigate, Component.noop)
	return widget
}

describe("widget editor over a PromQL widget", () => {
	it("opens on the PromQL tab and previews the query with the variable filled", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				expect(s.model.sourceMode).toBe("promql")
				assert.isFalse(isDirty(s.model))
				expect(gateOf(s.model)).toMatchObject({
					_tag: "Request",
					request: {
						endpoint: "promql_chart",
						params: {
							promql: 'sum by (job) (rate(http_requests_total{env=~"prod"}[$__rate_interval]))',
							legendFormat: "{{job}}",
							displayType: "line",
						},
					},
				})
			}),
		))

	it("renders the query, legend and min step fields", () =>
		expect(
			run(
				Effect.gen(function* () {
					const view = yield* drawnScene((yield* opened()).model, {
						board: BOARD,
						widgetId: "rate",
					})
					view.expect(text("PromQL query")).toExist()
					view.expect(text("Legend")).toExist()
					view.expect(text("Min step (s)")).toExist()
					view.expect(text("Run preview")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("shows the parser's message under the query when the preview refuses it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					sent(s, Msg.ChangedPreviewFailure({ message: "Invalid PromQL: unexpected end of input" }))
					const view = yield* drawnScene(s.model, { board: BOARD, widgetId: "rate" })
					view.expect(text("Invalid PromQL: unexpected end of input")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an edit waits for Run preview, and Apply writes the promql source", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				const before = gateOf(s.model)
				sent(
					s,
					Msg.ChangedPromql({ value: "up" }),
					Msg.ChangedPromqlLegend({ value: "{{instance}}" }),
					Msg.ChangedPromqlMinStep({ value: "60" }),
				)
				expect(gateOf(s.model)).toEqual(before)
				assert.isTrue(isDirty(s.model))
				sent(s, Msg.ClickedRunPreview())
				expect(gateOf(s.model)).toMatchObject({
					request: { params: { promql: "up", minStepSeconds: 60 } },
				})
				settled(s)
				expect(appliedWidget(s)?.dataSource).toEqual({
					kind: "promql",
					query: "up",
					legendFormat: "{{instance}}",
					minStepSeconds: 60,
					displayType: "line",
				})
			}),
		))

	it("a table's Row limit is saved on Apply and read back when the widget reopens", () =>
		run(
			Effect.gen(function* () {
				const table = boardOf({
					id: "jobs",
					visualization: "table",
					dataSource: {
						kind: "promql",
						query: "up",
						displayType: "table",
						transform: { limit: 50 },
					},
					display: { title: "Jobs" },
					layout: { x: 0, y: 0, w: 6, h: 4 },
				})
				const s = yield* opened(table, "jobs")
				expect(s.model.state?.tableLimit).toBe("50")
				sent(s, Msg.ChangedTableLimit({ value: "10" }))
				const widget = appliedWidget(s)
				expect(widget?.dataSource).toMatchObject({ kind: "promql", transform: { limit: 10 } })
				const reopened = yield* opened(boardOf(widget), "jobs")
				expect(reopened.model.state?.tableLimit).toBe("10")
			}),
		))

	it("an empty query blocks Run preview and Apply", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				sent(s, Msg.ChangedPromql({ value: "  " }))
				const staged = s.model.promql?.staged
				sent(s, Msg.ClickedRunPreview(), Msg.ClickedApply())
				expect(s.model.promql?.staged).toEqual(staged)
				expect(names(s)).not.toContain("widgetEditor/SaveDashboardWidget")
				settled(s)
			}),
		))

	it("a parse error shows under the query after the typing pause and blocks Run preview", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					typed(s, "sum(rate(up[5m])) +* 2", 22)
					assert.isNull(s.model.promql?.parseError)
					paused(s)
					expect(s.model.promql?.parseError).toMatchObject({ from: 19 })
					const staged = s.model.promql?.staged
					sent(s, Msg.ClickedRunPreview(), Msg.ClickedApply())
					expect(s.model.promql?.staged).toEqual(staged)
					expect(names(s)).not.toContain("widgetEditor/SaveDashboardWidget")
					settled(s)
					const view = yield* drawnScene(s.model, { board: BOARD, widgetId: "rate" })
					view.expect(text('Line 1, column 20: syntax error near "*"')).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a delay from an older keystroke parses nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				typed(s, "sum(rate(up[5m])) +* 2", 22)
				const seq = s.model.promql?.parseSeq ?? 0
				sent(s, Msg.ElapsedPromqlParseDelay({ seq: seq - 1 }))
				assert.isNull(s.model.promql?.parseError)
				settled(s)
			}),
		))
})

describe("the PromQL autocomplete", () => {
	it("typing a metric name lists the org's metrics, and Enter writes the highlighted one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					typed(s, "http_", 5)
					expect(discoveries(s)).toEqual([{ key: "__name__|", label: "__name__" }])
					discovered(s, "__name__|", ["http_requests_total", "process_cpu_seconds_total"])
					// The same context asks for nothing new.
					sent(s, Msg.GotPromqlCaret({ caret: 5, opens: true }))
					expect(discoveries(s)).toEqual([])
					const view = yield* drawnScene(s.model, { board: BOARD, widgetId: "rate" })
					view.expect(text("http_requests_total")).toExist()
					view.expect(text("process_cpu_seconds_total")).toBeAbsent()
					sent(s, Msg.PressedPromqlKey({ key: "Enter" }))
					expect(s.model.promql?.draft.query).toBe("http_requests_total")
					assert.isNull(s.model.promql?.completion)
					s.expectHas(FocusCaret)
					settled(s)
				}),
			),
		).resolves.toBeUndefined())

	it("an open suggestion list hides the half-typed query's parse error, which still blocks Apply", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* opened()
					typed(s, "rate(http_", 10)
					discovered(s, "__name__|", ["http_requests_total"])
					paused(s)
					assert.isNotNull(s.model.promql?.parseError)
					sent(s, Msg.ClickedApply())
					expect(names(s)).not.toContain("widgetEditor/SaveDashboardWidget")
					settled(s)
					const open = yield* drawnScene(s.model, { board: BOARD, widgetId: "rate" })
					open.expect(text("http_requests_total")).toExist()
					open.expect(text("unexpected end of input")).toBeAbsent()
					sent(s, Msg.PressedPromqlKey({ key: "Escape" }))
					const closed = yield* drawnScene(s.model, { board: BOARD, widgetId: "rate" })
					closed.expect(text("unexpected end of input")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("inside a matcher's quotes it asks for that label's values on that metric", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				typed(s, 'up{job="', 8)
				expect(discoveries(s)[0]).toEqual({
					key: 'job|{__name__="up"}',
					label: "job",
					match: '{__name__="up"}',
				})
				discovered(s, 'job|{__name__="up"}', ["api", "worker"])
				const listed = s.model
				sent(s, Msg.PressedPromqlKey({ key: "Escape" }))
				assert.isNull(s.model.promql?.completion)
				sent(s, Msg.GotPromqlCaret({ caret: 8, opens: true }))
				expect(s.model.promql?.completion).toEqual(listed.promql?.completion)
				sent(s, Msg.PressedPromqlKey({ key: "ArrowDown" }), Msg.PressedPromqlKey({ key: "Tab" }))
				expect(s.model.promql?.draft.query).toBe('up{job="worker')
				settled(s)
			}),
		))

	it("a pick mid-word replaces the rest of the word, not just what precedes the caret", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				typed(s, "rate(http_requests_total[5m])", 10)
				discovered(s, "__name__|", ["http_requests_total", "http_server_errors_total"])
				sent(s, Msg.PressedPromqlKey({ key: "ArrowDown" }), Msg.PressedPromqlKey({ key: "Enter" }))
				expect(s.model.promql?.draft.query).toBe("rate(http_server_errors_total[5m])")
				settled(s)
			}),
		))

	it("a pick stops at a quoted value's unescaped quote and at a subquery's step", () =>
		run(
			Effect.gen(function* () {
				const value = yield* opened()
				typed(value, 'up{job="ap\\"old"}', 10)
				discovered(value, 'job|{__name__="up"}', ["api"])
				sent(value, Msg.PressedPromqlKey({ key: "Enter" }))
				expect(value.model.promql?.draft.query).toBe('up{job="api"}')
				settled(value)
				const duration = yield* opened()
				typed(duration, "max_over_time(up[5m:1m])", 17)
				sent(
					duration,
					Msg.PressedPromqlKey({ key: "ArrowDown" }),
					Msg.PressedPromqlKey({ key: "Enter" }),
				)
				expect(duration.model.promql?.draft.query).toBe("max_over_time(up[$__interval:1m])")
				settled(duration)
			}),
		))

	it("with a full page of metrics, the typed prefix is asked only once typing pauses", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				typed(s, "zeb", 3)
				expect(discoveries(s)).toEqual([{ key: "__name__|", label: "__name__" }])
				discovered(
					s,
					"__name__|",
					Arr.makeBy(500, (i) => `metric_${i}`),
				)
				typed(s, "zebr", 4)
				expect(discoveries(s)).toEqual([])
				paused(s)
				expect(discoveries(s)).toEqual([
					{
						key: '__name__|{__name__=~"zebr.*"}',
						label: "__name__",
						match: '{__name__=~"zebr.*"}',
					},
				])
				settled(s)
			}),
		))

	it("a page of metrics that lands after typing paused still asks for the typed prefix", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				typed(s, "zebr", 4)
				paused(s)
				discovered(
					s,
					"__name__|",
					Arr.makeBy(500, (i) => `metric_${i}`),
				)
				expect(discoveries(s)).toEqual([
					{
						key: '__name__|{__name__=~"zebr.*"}',
						label: "__name__",
						match: '{__name__=~"zebr.*"}',
					},
				])
				settled(s)
			}),
		))

	it("the Builder tab previews a query set again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* opened()
				sent(s, Msg.ChangedSourceMode({ mode: "builder" }))
				expect(previewWidgetOf(s.model, storedOf(BOARD, "rate"))?.dataSource).not.toMatchObject({
					kind: "promql",
				})
				assert.isTrue(isDirty(s.model))
			}),
		))
})
