import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { String as Str } from "effect"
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

const str = (key: string, value: string) => ({ key, value: { stringValue: value } })
const redact = (
	name: string,
	scopes: ReadonlyArray<string>,
	match: {
		readonly keys?: ReadonlyArray<string>
		readonly detectors?: ReadonlyArray<string>
		readonly patterns?: ReadonlyArray<string>
	},
) => ({
	signals: ["traces", "logs", "metrics"],
	conditions: [{ field: "attribute", key: "kind", op: "eq", value: name }],
	action: { _tag: "redact", keys: [], detectors: [], patterns: [], scopes, method: "mask", ...match },
})

it("keeps every mask the spans of one resource ask for", () => {
	const rules = parseLocalIngestRules(
		JSON.stringify([
			redact("a", ["resource"], { keys: ["owner"], detectors: ["email"] }),
			redact("b", ["resource"], { patterns: ["secret-[0-9]+"] }),
		]),
	)
	expect(rules.problems).toEqual([])
	const span = (kind: string): Span => ({ name: "x", attributes: [str("kind", kind)] })
	const request: TraceRequest = {
		resourceSpans: [
			{
				resource: {
					attributes: [
						str("owner", "ada secret-1"),
						str("contact", "a@b.co secret-2"),
						{ key: "list", value: { arrayValue: { values: [{ stringValue: "a@b.co" }] } } },
					],
				},
				// The later span's rule changes less, and must not bring back what the first one masked.
				scopeSpans: [{ spans: [span("a")] }, { spans: [span("b")] }],
			},
		],
	}
	applyLocalIngestRules("traces", request, rules.compiled)
	expect(request.resourceSpans?.[0]?.resource?.attributes).toEqual([
		str("owner", "[REDACTED]"),
		str("contact", "[REDACTED:email] [REDACTED]"),
		{ key: "list", value: { arrayValue: { values: [{ stringValue: "[REDACTED:email]" }] } } },
	])
})

it("redacts scope and link attributes under the attributes scope, as the gateway does", () => {
	const compiled = (scope: string) =>
		parseLocalIngestRules(JSON.stringify([redact("a", [scope], { detectors: ["email"] })])).compiled
	const email = () => [str("owner", "a@b.co")]
	const masked = [str("owner", "[REDACTED:email]")]
	const record = (kind = "a") => ({ attributes: [str("kind", kind)] })
	const run = (scope: string) => {
		const traces = {
			resourceSpans: [
				{
					scopeSpans: [
						{
							scope: { attributes: email() },
							spans: [
								{ ...record(), links: [{ attributes: email() }] },
								{ ...record("b"), links: [{ attributes: email() }] },
							],
						},
						{ scope: { attributes: email() }, spans: [{ ...record("b"), links: [] }] },
					],
				},
			],
		}
		const logs = {
			resourceLogs: [{ scopeLogs: [{ scope: { attributes: email() }, logRecords: [record()] }] }],
		}
		const metrics = {
			resourceMetrics: [
				{
					scopeMetrics: [
						{
							scope: { attributes: email() },
							metrics: [{ name: "m", gauge: { dataPoints: [record()] } }],
						},
					],
				},
			],
		}
		const counts = [
			applyLocalIngestRules("traces", traces, compiled(scope)).redactedValues,
			applyLocalIngestRules("logs", logs, compiled(scope)).redactedValues,
			applyLocalIngestRules("metrics", metrics, compiled(scope)).redactedValues,
		]
		const [first, second] = traces.resourceSpans[0]?.scopeSpans ?? []
		return {
			counts,
			scopes: [
				first?.scope.attributes,
				logs.resourceLogs[0]?.scopeLogs[0]?.scope.attributes,
				metrics.resourceMetrics[0]?.scopeMetrics[0]?.scope.attributes,
			],
			link: first?.spans[0]?.links?.[0]?.attributes,
			// Neither its span nor, for the second scope, any span matched the rule.
			untouched: [first?.spans[1]?.links?.[0]?.attributes, second?.scope.attributes],
		}
	}
	expect(run("attributes")).toEqual({
		counts: [2, 1, 1],
		scopes: [masked, masked, masked],
		link: masked,
		untouched: [email(), email()],
	})
	expect(run("resource")).toEqual({
		counts: [0, 0, 0],
		scopes: [email(), email(), email()],
		link: email(),
		untouched: [email(), email()],
	})
})

it("redacts a bytes value of a megabyte", () => {
	const { compiled } = parseLocalIngestRules(
		JSON.stringify([redact("a", ["attributes"], { detectors: ["email"] })]),
	)
	const rest = Str.repeat(1_000_000)("x")
	const traces = {
		resourceSpans: [
			{
				scopeSpans: [
					{
						scope: {
							attributes: [{ key: "blob", value: { bytesValue: btoa(`a@b.co ${rest}`) } }],
						},
						spans: [{ attributes: [str("kind", "a")] }],
					},
				],
			},
		],
	}
	expect(applyLocalIngestRules("traces", traces, compiled).redactedValues).toBeGreaterThan(0)
	const value = traces.resourceSpans[0]?.scopeSpans[0]?.scope.attributes[0]?.value.bytesValue ?? ""
	expect(Str.endsWith(rest)(atob(value))).toBe(true)
	expect(atob(value)).not.toContain("a@b.co")
})
