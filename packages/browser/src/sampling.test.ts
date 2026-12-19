import { clearSessionSink } from "@maple/browser-session"
import { ROOT_CONTEXT, trace, TraceFlags } from "@opentelemetry/api"
import { SamplingDecision } from "./sdk/tracer"
import { afterEach, describe, expect, it } from "vitest"

import { keepContext, SessionSampler } from "./sampling"

// The sampling math itself is tested in @maple/sdk-core; this is the OTel adapter.
const TRACE_ID = "0af7651916cd43dd8448eb211c80319c"
const parent = (flags: number) =>
	trace.setSpanContext(ROOT_CONTEXT, { traceId: TRACE_ID, spanId: "b7ad6b7169203331", traceFlags: flags })

afterEach(() => clearSessionSink())

describe("SessionSampler", () => {
	it("follows the parent's decision, including a server-rendered one", () => {
		const sampler = new SessionSampler(0)
		expect(sampler.shouldSample(parent(TraceFlags.SAMPLED)).decision).toBe(
			SamplingDecision.RECORD_AND_SAMPLED,
		)
		expect(new SessionSampler(1).shouldSample(parent(TraceFlags.NONE)).decision).toBe(
			SamplingDecision.NOT_RECORD,
		)
	})

	it("always samples a kept context, detaching it from an unsampled parent", () => {
		const sampler = new SessionSampler(0)
		expect(sampler.shouldSample(keepContext(ROOT_CONTEXT)).decision).toBe(
			SamplingDecision.RECORD_AND_SAMPLED,
		)
		const kept = keepContext(parent(TraceFlags.NONE))
		expect(trace.getSpanContext(kept)).toBeUndefined()
		expect(sampler.shouldSample(kept).decision).toBe(SamplingDecision.RECORD_AND_SAMPLED)
		expect(trace.getSpanContext(keepContext(parent(TraceFlags.SAMPLED)))?.traceId).toBe(TRACE_ID)
	})
})
