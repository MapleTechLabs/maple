// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { TestHost } from "@effect/ui/testing"
import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Option, Schema, Array as Arr } from "effect"
import { makeSpanBuffer, type OtlpSpan } from "../shared/flushable-tracer.js"
import { observe, type MapleEffectUiOptions } from "./make.js"

const BoardMessage = UiSchema.TaggedEnum({
	ClickedLoad: { boardId: Schema.String, search: Schema.String },
	ClickedFocus: {},
	ClickedBreak: {},
	LoadedBoard: {},
	FocusedRow: {},
	Broke: {},
})

const LoadBoard = Command.make("LoadBoard", { args: { boardId: Schema.String, search: Schema.String } }, () =>
	Effect.as(Effect.withSpan(Effect.void, "RpcClient.board.get"), BoardMessage.LoadedBoard()),
)
const FocusRow = Command.make("FocusRow", { args: {} }, () => Effect.succeed(BoardMessage.FocusedRow()))
const Break = Command.make("Break", { args: {} }, () =>
	Effect.as(Effect.die(new TypeError("board exploded")), BoardMessage.Broke()),
)

class ListWidgets extends Query.Service<ListWidgets>()("ListWidgets", {
	success: Schema.Array(Schema.String),
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(Effect.succeed(() => Effect.succeed(["a", "b"])))
}

const Board = Html.component({
	name: "Board",
	model: Schema.Struct({ loads: Schema.Finite }),
	message: BoardMessage,
	queries: { widgets: { query: ListWidgets, args: () => ({}) } },
}).make({
	init: () => ({ loads: 0 }),
	update: {
		ClickedLoad: ($, { boardId, search }) => $.run(LoadBoard.make({ boardId, search })),
		ClickedFocus: ($) => $.run(FocusRow.make({})),
		ClickedBreak: ($) => $.run(Break.make({})),
		LoadedBoard: ($) => $.evolve({ loads: $.model.loads + 1 }),
		FocusedRow: ($) => $.model,
		Broke: ($) => $.model,
	},
	view: (h) => h.div("board"),
})

interface Captured {
	readonly error: unknown
	readonly name: string | undefined
	readonly attributes: Readonly<Record<string, unknown>>
}

const setup = (options: MapleEffectUiOptions = {}) => {
	const buffer = makeSpanBuffer()
	const captured: Array<Captured> = []
	const observed = observe({
		slowPhases: false,
		...options,
		captureException: (error, capture) => {
			captured.push({ error, name: capture?.name, attributes: capture?.attributes ?? {} })
		},
	}).pipe(Layer.provideMerge(buffer.tracerLayer))
	const mount = TestHost.mount(Board, {}).pipe(Effect.provide(observed))
	return { buffer, captured, mount }
}

const byName = (spans: ReadonlyArray<OtlpSpan>, name: string) =>
	Option.getOrUndefined(Arr.findFirst(spans, (span) => span.name === name))
const attribute = (span: OtlpSpan | undefined, key: string) =>
	span === undefined
		? undefined
		: Option.getOrUndefined(
				Option.map(
					Arr.findFirst(span.attributes, (kv) => kv.key === key),
					(kv) => kv.value,
				),
			)
const keys = (span: OtlpSpan | undefined) => Arr.map(span?.attributes ?? [], (kv) => kv.key)

describe("Effect UI telemetry", () => {
	it.layer(Layer.mergeAll(ListWidgets.layer, TestHost.layer()), { buildPerTest: true })((it) => {
		it.effect("exports a Command with the message that issued it and its scrubbed args", () =>
			Effect.gen(function* () {
				const { buffer, mount } = setup()
				const root = yield* mount
				yield* TestHost.settle
				buffer.drain()
				root.send(BoardMessage.ClickedLoad({ boardId: "b_1", search: "my secret notes" }))
				yield* TestHost.settle
				const spans = buffer.drain()
				const command = byName(spans, "LoadBoard")
				expect(byName(spans, "RpcClient.board.get")?.parentSpanId).toBe(command?.spanId)
				expect(attribute(command, "maple.effect_ui.message")).toEqual({ stringValue: "ClickedLoad" })
				expect(attribute(command, "maple.effect_ui.arg.boardId")).toEqual({ stringValue: "b_1" })
				expect(attribute(command, "maple.effect_ui.arg.search")).toEqual({
					stringValue: "[redacted]",
				})
				expect(attribute(command, "maple.effect_ui.path")).toEqual({ stringValue: "/Board" })
				expect(attribute(command, "maple.effect_ui.command.mode")).toBeDefined()
				// The runtime's raw attributes never leave: a message can hold what a user typed.
				expect(Arr.intersection(keys(command), ["message", "path", "mode"])).toEqual([])
			}),
		)

		it.effect("records each phase over its threshold as a span, other phases on their defaults", () =>
			Effect.gen(function* () {
				// Below zero, every view counts as slow; Update and Flush keep 16 and 50 ms.
				const { buffer, mount } = setup({ slowPhases: { View: -1 } })
				const root = yield* mount
				yield* TestHost.settle
				root.send(BoardMessage.ClickedFocus())
				yield* TestHost.settle
				const spans = buffer.drain()
				const view = byName(spans, "effect_ui.view")
				expect(attribute(view, "maple.effect_ui.phase")).toEqual({ stringValue: "View" })
				expect(attribute(view, "maple.effect_ui.threshold_ms")).toEqual({ intValue: -1 })
				expect(attribute(view, "maple.effect_ui.path")).toEqual({ stringValue: "/Board" })
				expect(byName(spans, "effect_ui.flush")).toBeUndefined()
			}),
		)

		it.effect("drops a Command that finished without a child span, unless it is kept", () =>
			Effect.gen(function* () {
				const dropped = setup()
				const root = yield* dropped.mount
				yield* TestHost.settle
				root.send(BoardMessage.ClickedFocus())
				yield* TestHost.settle
				expect(byName(dropped.buffer.drain(), "FocusRow")).toBeUndefined()

				const kept = setup({ keepCommands: ["FocusRow"] })
				const keptRoot = yield* kept.mount
				yield* TestHost.settle
				keptRoot.send(BoardMessage.ClickedFocus())
				yield* TestHost.settle
				const span = byName(kept.buffer.drain(), "FocusRow")
				expect(attribute(span, "maple.effect_ui.message")).toEqual({ stringValue: "ClickedFocus" })
			}),
		)

		it.effect("exports a query fetch with its trigger", () =>
			Effect.gen(function* () {
				const { buffer, mount } = setup()
				yield* mount
				yield* TestHost.settle
				const fetch = byName(buffer.drain(), "ListWidgets")
				expect(attribute(fetch, "maple.effect_ui.query.trigger")).toBeDefined()
				expect(attribute(fetch, "maple.effect_ui.query.restart")).toEqual({ boolValue: false })
				expect(keys(fetch)).not.toContain("trigger")
			}),
		)

		it.effect("reports a failed instance with where it failed and the messages before it", () =>
			Effect.gen(function* () {
				const { captured, mount } = setup()
				const root = yield* mount
				yield* TestHost.settle
				root.send(BoardMessage.ClickedFocus())
				root.send(BoardMessage.ClickedBreak())
				yield* Effect.exit(TestHost.settle)
				const failure = Arr.findFirst(captured, (entry) => entry.name === "effect_ui.failure")
				expect(Option.map(failure, (entry) => entry.attributes)).toEqual(
					Option.some({
						"maple.exception.source": "effect_ui.failure",
						"maple.effect_ui.failed_in": "command",
						"maple.effect_ui.failed_name": "Break",
						"maple.effect_ui.component": "Board",
						"maple.effect_ui.path": "/Board",
						"maple.effect_ui.recent_messages": ["ClickedFocus", "FocusedRow", "ClickedBreak"],
					}),
				)
				expect(Option.map(failure, (entry) => entry.error)).toEqual(
					Option.some(new TypeError("board exploded")),
				)
			}),
		)
	})
})
