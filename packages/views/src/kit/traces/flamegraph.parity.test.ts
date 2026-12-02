// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Layer, Option } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { RICH_TRACE, SMALL_TRACE, spanIdOf, traceOf } from "../../fixtures/trace-fixture"
import { componentHtml, firstDifference, foldkitHtml } from "../../parity/render"
import * as FoldkitFlamegraph from "../../traces/flamegraph"
import { view as foldkitView } from "../../traces/flamegraph-view"
import type { TraceData } from "../../traces/trace-data"
import { flamegraphInputOf, flamegraphProbe, type FlamegraphModel, type FlamegraphProps } from "./Flamegraph"

const ID = "trace-flame"

const propsOf = (trace: TraceData, selectedSpanId: string | null = null): FlamegraphProps => ({
	id: ID,
	rootSpans: trace.rootSpans,
	totalDurationMs: trace.totalDurationMs,
	traceStartTime: trace.traceStartTime ?? "",
	services: [...new Set(Arr.map(trace.spans, (span) => span.serviceName))],
	selectedSpanId,
})

/** The Foldkit flamegraph and the port at one zoom and selection: `null` when the markup is the same. */
const difference = async (props: FlamegraphProps, model: FlamegraphModel): Promise<string | null> => {
	const foldkitModel = {
		...FoldkitFlamegraph.init(ID),
		focusedSpanId: Option.fromNullishOr(model.focusedSpanId),
	}
	const [want, got] = await Promise.all([
		foldkitHtml((h: HtmlBuilder<unknown>) =>
			foldkitView(
				h,
				foldkitModel,
				{
					input: flamegraphInputOf(props),
					selectedSpanId: Option.fromNullishOr(props.selectedSpanId),
				},
				(message) => message,
			),
		),
		componentHtml(flamegraphProbe(model), props, Layer.empty),
	])
	return firstDifference(want, got)
}

const RICH = propsOf(RICH_TRACE)
const UNZOOMED: FlamegraphModel = { focusedSpanId: null }

describe("flamegraph parity", () => {
	it("the whole trace: ticks, bars with their labels, the legend", async () => {
		expect(await difference(RICH, UNZOOMED)).toBeNull()
	})

	it("a small trace", async () => {
		expect(await difference(propsOf(SMALL_TRACE), UNZOOMED)).toBeNull()
	})

	it("zoomed into a span: the crumb, Reset and the minimap", async () => {
		const [root] = RICH_TRACE.rootSpans
		const child = root?.children[0]
		expect(child).toBeDefined()
		expect(await difference(RICH, { focusedSpanId: child?.spanId ?? null })).toBeNull()
	})

	it("a selected span rings its bar", async () => {
		const selected = propsOf(RICH_TRACE, RICH_TRACE.rootSpans[0]?.spanId ?? spanIdOf("x"))
		expect(await difference(selected, UNZOOMED)).toBeNull()
	})

	it("no spans: the empty line", async () => {
		expect(await difference(propsOf(traceOf([])), UNZOOMED)).toBeNull()
	})
})
