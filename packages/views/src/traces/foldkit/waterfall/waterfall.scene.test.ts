import { SpanId, TraceId } from "@maple/domain"
import { Schema, Array as Arr, String as Str } from "effect"
import {
	all,
	click,
	expect as expectView,
	expectAll,
	expectOutMessage,
	given,
	Mount,
	role,
	scene,
	text,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import { OutMessage } from "./model"
import { type Model } from "./model"
import { Message } from "./model"
import { init, setSelectedSpanId, update } from "./update"
import { view as waterfallView } from "./view"
import { VirtualizeWaterfall } from "./virtualize"

const traceId = Schema.decodeSync(TraceId)("6843a8853182b32339b2dd5120d423f2")

const node = (
	id: string,
	depth: number,
	children: ReadonlyArray<SpanNodeData> = [],
	status = "Ok",
): SpanNodeData => ({
	traceId,
	spanId: Schema.decodeSync(SpanId)(Str.padEnd(16, "0")(id)),
	parentSpanId: "",
	spanName: `span ${id}`,
	serviceName: "storefront",
	spanKind: "Server",
	durationMs: 10,
	startTime: "2026-10-01T11:43:32.411Z",
	statusCode: status,
	statusMessage: "",
	spanAttributes: {},
	resourceAttributes: {},
	children: Arr.map(children, (child) => ({ ...child, parentSpanId: Str.padEnd(16, "0")(id) })),
	depth,
})

const idOf = (id: string) => Str.padEnd(16, "0")(id)

/** root → a → b → c: three parents, four rows. */
const small: TraceData = {
	traceId,
	spans: [],
	rootSpans: [node("r", 0, [node("a", 1, [node("b", 2, [node("c", 3)])])])],
	totalDurationMs: 10,
	traceStartTime: "2026-10-01T11:43:32.411Z",
}

const entered = (trace: TraceData = small, selectedSpanId: string | null = null): Model =>
	init({ trace, traceStartTime: "2026-10-01T11:43:32.411Z", selectedSpanId }).model

const windowOver = (count: number) =>
	Message.ChangedVirtualWindow({
		rows: Array.from({ length: count }, (_, index) => ({ index, start: index * 33 })),
		totalSize: count * 33,
	})

const view = withViewInputs(waterfallView, {})()

describe("waterfall", () => {
	test("a short trace opens every parent; a long one folds deep levels but keeps errors open", () => {
		expect(new Set(entered().expanded)).toEqual(new Set([idOf("r"), idOf("a"), idOf("b")]))
		const deep = node("d0", 3, [node("d1", 4, [node("d2", 5)])])
		const failing = node("e0", 3, [node("e1", 4, [], "Error")])
		const filler = Array.from({ length: 24 }, (_, i) => node(`f${i}`, 1))
		const long: TraceData = {
			...small,
			rootSpans: [node("r", 0, [node("a", 1, [node("b", 2, [deep, failing])]), ...filler])],
		}
		const expanded = new Set(entered(long).expanded)
		expect(expanded.has(idOf("b"))).toBe(true)
		expect(expanded.has(idOf("d0"))).toBe(false)
		expect(expanded.has(idOf("e0"))).toBe(true)
	})

	test("collapsing hides rows and the header counts what is hidden", () => {
		scene(
			{ update, view },
			given(update(entered(), windowOver(4)).model),
			Mount.resolve(VirtualizeWaterfall, windowOver(4)),
			expectView(text("span c")).toExist(),
			click(role("button", { name: "Collapse all" })),
			expectView(text("span c")).not.toExist(),
			expectView(text("span a")).not.toExist(),
			expectView(text("span r")).toExist(),
		)
		const collapsed = update(entered(), Message.ClickedToggle({ spanId: idOf("a") })).model
		expect(collapsed.expanded).not.toContain(idOf("a"))
	})

	test("depth controls step one level and go all the way", () => {
		const oneUp = update(entered(), Message.ClickedCollapseOneLevel()).model
		expect(new Set(oneUp.expanded)).toEqual(new Set([idOf("r"), idOf("a")]))
		const oneDown = update(oneUp, Message.ClickedExpandOneLevel()).model
		expect(new Set(oneDown.expanded)).toEqual(new Set([idOf("r"), idOf("a"), idOf("b")]))
		const none = update(oneDown, Message.ClickedCollapseAll()).model
		expect(none.expanded).toEqual([])
		expect(new Set(update(none, Message.ClickedExpandAll()).model.expanded)).toEqual(
			new Set([idOf("r"), idOf("a"), idOf("b")]),
		)
	})

	test("clicking a row asks the page to select it", () => {
		expect(update(entered(), Message.ClickedRow({ spanId: idOf("b") })).outMessage).toEqual(
			OutMessage.SelectedSpan({ spanId: idOf("b") }),
		)
		scene(
			{ update, view },
			given(update(entered(), windowOver(4)).model),
			Mount.resolve(VirtualizeWaterfall, windowOver(4)),
			click(role("button", { name: /span b/ })),
			expectOutMessage(OutMessage.SelectedSpan({ spanId: idOf("b") })),
		)
	})

	test("rows mark what each span called and what runs the service it enters", () => {
		const api = { "telemetry.sdk.name": "effect", "process.runtime.name": "bun" }
		const query = {
			...node("q", 1),
			spanAttributes: { "db.system.name": "postgresql" },
			resourceAttributes: api,
		}
		const worker = {
			...node("w", 1),
			serviceName: "edge",
			resourceAttributes: { "cloud.platform": "cloudflare.workers", "process.runtime.name": "workerd" },
		}
		const llm = {
			...node("l", 1),
			serviceName: "agent",
			spanAttributes: { "gen_ai.provider.name": "anthropic" },
			resourceAttributes: { "telemetry.sdk.language": "python" },
		}
		const trace: TraceData = {
			...small,
			rootSpans: [{ ...node("r", 0, [query, llm, worker]), resourceAttributes: api }],
		}
		scene(
			{ update, view },
			given(update(entered(trace), windowOver(4)).model),
			Mount.resolve(VirtualizeWaterfall, windowOver(4)),
			expectView(role("img", { name: "PostgreSQL" })).toExist(),
			expectView(role("img", { name: "Cloudflare Worker" })).toExist(),
			expectView(role("img", { name: "LLM call · Anthropic" })).toExist(),
			expectView(role("img", { name: "Python" })).toExist(),
			// The query stays in the root's service, so only the root carries its runtime.
			expectAll(all.role("img", { name: "Effect on Bun" })).toHaveCount(1),
		)
	})

	test("a selection made after mount reveals its ancestors without undoing user toggles", () => {
		const folded = update(entered(), Message.ClickedCollapseAll()).model
		const selected = setSelectedSpanId(folded, idOf("c")).model
		expect(new Set(selected.expanded)).toEqual(new Set([idOf("r"), idOf("a"), idOf("b")]))
		expect(selected.selectedSpanId).toBe(idOf("c"))
	})
})
