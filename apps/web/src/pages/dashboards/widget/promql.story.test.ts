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
})
