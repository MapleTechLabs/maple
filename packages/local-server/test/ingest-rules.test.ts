import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { applyLocalIngestRules, makeLocalIngestRulesSource, parseLocalIngestRules } from "../src/ingest-rules"
import type { Span, TraceRequest } from "../src/otlp/encode"

const halfOfApi = parseLocalIngestRules(
	JSON.stringify([
		{
			signals: ["traces"],
			conditions: [{ field: "service_name", op: "eq", value: "api" }],
			action: { _tag: "drop", keepPercent: 50 },
		},
	]),
)

// A trace id the 50% bucket keeps (the shared drop fixtures use it).
const KEPT = "a3ce929d0e0e47364bf92f3577b34da6"

const sampled = (span: Span) => {
	const request: TraceRequest = {
		resourceSpans: [
			{
				resource: { attributes: [{ key: "service.name", value: { stringValue: "api" } }] },
				scopeSpans: [
					{
						spans: [{ traceId: KEPT, name: "GET /users", ...span }],
					},
				],
			},
		],
	}
	const outcome = applyLocalIngestRules("traces", request, halfOfApi.compiled)
	return { outcome, attributes: request.resourceSpans?.[0]?.scopeSpans?.[0]?.spans?.[0]?.attributes }
}

it("weighs a span a sampling rule kept, on top of the weight its tracestate carries", () => {
	expect(halfOfApi.problems).toEqual([])
	expect(sampled({})).toEqual({
		outcome: { dropped: 0, redactedValues: 0 },
		attributes: [{ key: "SampleRate", value: { stringValue: "2" } }],
	})
	// A head sampler kept one in four; the rule kept half of those.
	expect(sampled({ traceState: "ot=th:c" }).attributes).toEqual([
		{ key: "SampleRate", value: { stringValue: "8" } },
	])
})

it("applies the rules once an unreadable file can be read, though its contents never changed", () => {
	const dir = mkdtempSync(join(tmpdir(), "maple-ingest-rules-"))
	const file = join(dir, "ingest-rules.json")
	writeFileSync(
		file,
		JSON.stringify([
			{
				signals: ["traces"],
				conditions: [{ field: "service_name", op: "eq", value: "api" }],
				action: { _tag: "drop", keepPercent: 50 },
			},
		]),
	)
	chmodSync(file, 0o000)
	const source = makeLocalIngestRulesSource(file)
	expect(source().rules.problems[0]).toContain("could not be read")
	expect(source().reloaded).toBe(false)
	chmodSync(file, 0o600)
	const fixed = source()
	expect(fixed.reloaded).toBe(true)
	expect(fixed.rules.problems).toEqual([])
	rmSync(dir, { recursive: true, force: true })
})
