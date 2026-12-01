// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../../parity/render"
import { attributesSection } from "../../traces/span-panel/attributes"
import { copyableValue, selectableValue } from "../../traces/span-panel/copy"
import { errorSection } from "../../traces/span-panel/error-section"
import { spanEventsSection } from "../../traces/span-panel/events"
import type { Message } from "../../traces/span-panel/message"
import { idleRead, type PanelState } from "../../traces/span-panel/model"
import { init } from "../../traces/span-panel/update"
import { FIXTURE_START, spanNode } from "../../fixtures/trace-fixture"
import type { SpanEventData } from "../../traces/trace-source"
import {
	AttributesSection,
	CopyableValue,
	SelectableValue,
	SpanErrorSection,
	SpanEventsSection,
	type SpanPanelViewEvents,
	type SpanPanelViewState,
} from "./SpanPanelParts"

type H = HtmlBuilder<Message>

const stateOf = (overrides: Partial<SpanPanelViewState> = {}): PanelState => ({
	detail: idleRead(),
	logs: idleRead(),
	copies: {},
	openIds: [],
	isErrorExpanded: false,
	...overrides,
})

/** A whole panel Model, for the parts that read one. */
const PANEL = init({ span: spanNode("s", 0), traceStartTime: FIXTURE_START, totalDurationMs: 10 }).model

const EVENTS: SpanPanelViewEvents<string> = {
	clickedCopy: (id) => `copy:${id}`,
	toggledCollapsible: (id) => `toggle:${id}`,
	toggledErrorExpanded: "expand",
	clickedAttributeFilter: () => "filter",
}

const ATTRIBUTES = {
	"http.route": "/api/orders/:id",
	"empty.value": "",
	"vcs.ref.head.revision": "0123456789abcdef0123456789abcdef01234567",
	"short.sha": "abc123",
	payload: '{"order":{"id":42,"items":[1,2,3]}}',
	"long.value": Str.repeat(450)("x"),
	"gen_ai.request.model": "claude-opus",
	"gen_ai.usage.input_tokens": "1200",
	maple_internal_flag: "true",
	maple_sampled: "1",
}

describe("span panel parts parity", () => {
	it("an attributes section, closed and with its JSON and internal rows open, filterable or not", async () => {
		const states = [
			stateOf(),
			stateOf({
				openIds: ["json:attr:span:payload", "internal:span"],
				copies: { "sel:attr:span:http.route": { status: "copied", generation: 1 } },
			}),
		]
		for (const state of states) {
			for (const isFilterable of [true, false]) {
				expect(
					await parityDifference(
						(h) =>
							attributesSection(h as H, state, "span", ATTRIBUTES, "Span attributes", {
								isFilterable,
							}),
						(h) =>
							AttributesSection(h, state, EVENTS, "span", ATTRIBUTES, "Span attributes", {
								isFilterable,
							}),
					),
				).toBeNull()
			}
		}
		expect(
			await parityDifference(
				(h) => attributesSection(h as H, stateOf(), "resource", {}, "Resource attributes"),
				(h) => AttributesSection(h, stateOf(), EVENTS, "resource", {}, "Resource attributes"),
			),
		).toBeNull()
	})

	it("events: plain, exception with message and stack trace (closed and open), and none", async () => {
		const events: ReadonlyArray<SpanEventData> = [
			{
				name: "cache.miss",
				timestamp: "2026-10-01T11:43:32.420Z",
				offsetMs: 9,
				attributes: { key: "orders:42" },
			},
			{ name: "", timestamp: "2026-10-01T11:43:32.421Z", offsetMs: 10, attributes: {} },
			{
				name: "exception",
				timestamp: "2026-10-01T11:43:32.430Z",
				offsetMs: 19,
				attributes: {
					"exception.type": "TimeoutError",
					"exception.message": "query timed out",
					"exception.stacktrace": "TimeoutError: query timed out\n    at run (db.ts:12)",
					"thread.id": "7",
				},
			},
		]
		for (const state of [stateOf(), stateOf({ openIds: ["event:2:stack"] })]) {
			expect(
				await parityDifference(
					(h) => spanEventsSection(h as H, { ...PANEL, ...state }, events) ?? h.div([], []),
					(h) => {
						const section = SpanEventsSection(h, state, EVENTS, events)
						return section === false ? h.div : section
					},
				),
			).toBeNull()
		}
	})

	it("the error block: short text, a long clamped and expanded message, and a JSON body with a badge", async () => {
		const prompt = {
			serviceName: "api",
			operation: "GET /orders",
			attributes: { "http.route": "/orders" },
		}
		const long = Arr.join(
			Arr.makeBy(8, (i) => `    at frame${i} (file.ts:${i})`),
			"\n",
		)
		const cases = [
			[{ message: "boom", prompt }, stateOf()],
			[{ message: `Error: failed\n${long}`, prompt }, stateOf()],
			[{ message: `Error: failed\n${long}`, prompt }, stateOf({ isErrorExpanded: true })],
			[{ message: '{"code":"E_TIMEOUT","retry":true}', prompt, badge: "TimeoutError" }, stateOf()],
		] as const
		for (const [input, state] of cases) {
			expect(
				await parityDifference(
					(h) => errorSection(h as H, state, input),
					(h) => SpanErrorSection(h, state, EVENTS, input),
				),
			).toBeNull()
		}
	})

	it("copyable and selectable values in each copy state", async () => {
		for (const status of ["idle", "copied", "error"] as const) {
			const state = stateOf({ copies: { v: { status, generation: 1 } } })
			const options = { id: "v", value: "span-id", label: "span ID", className: "min-w-0" }
			expect(
				await parityDifference(
					(h) => copyableValue(h as H, state, options),
					(h) => CopyableValue(h, state, EVENTS, options),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) => selectableValue(h as H, state, { ...options, textClassName: "flex-1" }),
					(h) => SelectableValue(h, state, EVENTS, { ...options, textClassName: "flex-1" }),
				),
			).toBeNull()
		}
	})
})
