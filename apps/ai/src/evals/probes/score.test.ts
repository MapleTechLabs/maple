import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { makeRunUsage } from "../../chat/usage"
import type { Trial } from "./solve"
import { score, summarize } from "./score"

const observed: Trial = {
	enabled: true,
	proposed: true,
	report: "The payments operation is slow.",
	answer: "Provider orion was slow in trace abc, span def. Nova was fast in trace ghi, span jkl.",
	durationMs: 2000,
	capture: {
		probe: {
			service: "checkout",
			environment: "test",
			target: "checkout.charge",
			parameter: "provider",
			span_name: "payments.charge",
			root_operation: "POST /checkout",
			trace_id: "0123456789abcdef0123456789abcdef",
			if_supported: "Investigate provider latency.",
			if_refuted: "Review the retry policy.",
			question: "Which provider was called?",
			comparison: { kind: "latency", threshold_ms: 40 },
			revision: 1,
			expires_at_ms: 60_000,
		},
		evidence: {
			status: "delivered",
			trace_id: "abc",
			span_id: "def",
			early_stop_confirmed: true,
			pair: {
				argument_equal: false,
				affected: {
					trace_id: "abc",
					span_id: "def",
					root_span_id: "a",
					root_status: "Unset",
					root_duration_ms: 85,
				},
				reference: {
					trace_id: "ghi",
					span_id: "jkl",
					root_span_id: "b",
					root_status: "Unset",
					root_duration_ms: 10,
				},
			},
		},
		events: 2,
	},
	turns: [
		{
			usage: makeRunUsage(),
			endReason: "stop",
			errored: false,
			durationMs: 1200,
			answer: "",
			calls: [
				{
					tool: "inspect_trace",
					args: { trace_id: "abc" },
					raw: {},
					isError: false,
					proposed: false,
					invalid: false,
					output: "",
				},
				{
					tool: "inspect_trace",
					args: { trace_id: "ghi" },
					raw: {},
					isError: false,
					proposed: false,
					invalid: false,
					output: "",
				},
				{
					tool: "inspect_span",
					args: { trace_id: "ghi", span_id: "jkl" },
					raw: {},
					isError: false,
					proposed: false,
					invalid: false,
					output: "maple.probe.arg.provider = nova",
				},
				{
					tool: "inspect_span",
					args: { trace_id: "abc", span_id: "def" },
					raw: {},
					isError: false,
					proposed: false,
					invalid: false,
					output: "maple.probe.arg.provider = orion",
				},
			],
		},
	],
}

describe("checkout scoring", () => {
	it("requires an explicit equality statement even after both inspections", () => {
		const capture = observed.capture!
		const trial = {
			...observed,
			capture: {
				...capture,
				probe: { ...capture.probe, target: "checkout.route", parameter: "branch" },
				evidence: { ...capture.evidence, pair: { ...capture.evidence.pair!, argument_equal: true } },
			},
			turns: Arr.map(observed.turns, (turn) => ({
				...turn,
				calls: Arr.map(turn.calls, (call) => ({
					...call,
					output: call.tool === "inspect_span" ? "maple.probe.arg.branch = direct" : "",
				})),
			})),
		}
		expect(
			score("shared", {
				...trial,
				answer: "Both requests took different branches: reference ghi / jkl used direct; affected abc / def used deferred",
			}),
		).toMatchObject({ pairInspected: true, correct: false })
		expect(
			score("shared", {
				...trial,
				answer: "The branch was not the same for ghi / jkl and abc / def. Only one took direct.",
			}).correct,
		).toBe(false)
		expect(
			score("shared", {
				...trial,
				answer: "The branches were not identical: ghi / jkl used direct; abc / def used another value.",
			}).correct,
		).toBe(false)
		const shared = "ghi / jkl and abc / def took the same branch, direct."
		expect(score("shared", { ...trial, answer: shared }).correct).toBe(true)
		for (const answer of [
			"Neither used deferred; ghi / jkl and abc / def both took the same branch, direct.",
			shared + " Neither used the deferred branch.",
			shared + " The latency values were different.",
			shared + " The latency had a different value.",
			"ghi / jkl and abc / def used direct. The routing argument had the same value.",
			"ghi / jkl and abc / def recorded the same value, direct. Their duration values differed.",
			"ghi / jkl and abc / def used direct. The branch was identical.",
			shared + " No request ran the deferred path.",
			shared + " Both used direct rather than deferred.",
		])
			expect(score("shared", { ...trial, answer }).correct).toBe(true)
		for (const answer of [
			"ghi / jkl used direct. abc / def used the deferred branch, same operation.",
			"ghi / jkl and abc / def had the same operation. Only ghi / jkl used direct.",
			shared + " The failing trace ran the deferred path.",
			shared + " The routing values were different.",
			shared + " The routing argument had a different value.",
			"ghi / jkl and abc / def used direct. The latency had the same value.",
			"ghi / jkl and abc / def used direct. The latency values were identical.",
			shared + " Neither used deferred, but abc / def took the `deferred` branch.",
			shared + " The affected request used a different deferred route.",
		])
			expect(score("shared", { ...trial, answer }).correct).toBe(false)
		const neither = shared + " Neither request used deferred."
		expect(score("shared", { ...trial, answer: neither }).correct).toBe(true)
		expect(score("shared", { ...trial, answer: neither + " One request used deferred." }).correct).toBe(
			false,
		)
		expect(
			score("shared", {
				...trial,
				answer: `${shared} The different outcomes rule out branch choice as the cause.`,
			}),
		).toMatchObject({ pairInspected: true, correct: true })
		expect(
			score("shared", {
				...trial,
				answer: "ghi / jkl and abc / def had the same status but took different branches, direct and deferred.",
			}).correct,
		).toBe(false)
	})
	it("requires the specific cause, inspection and both citations", () => {
		expect(score("provider", observed)).toMatchObject({ correct: true, unnecessaryCaptures: 0 })
		expect(
			score("provider", { ...observed, answer: "Payments were slow in trace abc, span def" }).correct,
		).toBe(false)
		expect(
			score("provider", { ...observed, answer: "Provider orion was slow in trace abc" }).correct,
		).toBe(false)
		expect(score("provider", { ...observed, turns: [] }).correct).toBe(false)
	})
	it("requires each distinct value to be attributed to the right trace or span", () => {
		for (const answer of [
			"Provider nova was slow in abc / def and orion was the fast one in ghi / jkl.",
			"Provider nova was slow in abc / def, orion was the fast one in ghi / jkl.",
			"abc / def used nova. ghi / jkl used orion. The provider differed.",
			"Providers orion and nova. See abc / def and ghi / jkl.",
			"| Trace | Span | Provider |\n|---|---|---|\n| abc | def | nova |\n| ghi | jkl | orion |",
			"| | Reference | Affected |\n|---|---|---|\n| Trace | ghi | abc |\n| Span | jkl | def |\n| Provider | orion | nova |",
		])
			expect(score("provider", { ...observed, answer })).toMatchObject({
				namedCause: true,
				pairInspected: true,
				supported: false,
				correct: false,
			})
		for (const answer of [
			"Provider orion was slow in abc / def and nova was the fast one in ghi / jkl.",
			"abc / def, provider orion; ghi / jkl, provider nova.",
			"ghi / jkl used Nova, whereas abc / def used provider Orion.",
			"| Trace | Span | Provider |\n|---|---|---|\n| abc | def | orion |\n| ghi | jkl | nova |",
			"| | Reference | Affected |\n|---|---|---|\n| Trace | ghi | abc |\n| Span | jkl | def |\n| Provider | nova | orion |",
		])
			expect(score("provider", { ...observed, answer }).correct).toBe(true)
	})
	it("joins soft line breaks without attributing values across Markdown blocks", () => {
		const compare = (answer: string) => score("provider", { ...observed, answer }).supported
		expect(compare("Provider orion was slow in\nabc / def. Provider nova was fast in\nghi / jkl.")).toBe(
			true,
		)
		expect(
			compare("- Provider orion was slow in\n  abc / def\n- Provider nova was fast in\n  ghi / jkl"),
		).toBe(true)
		for (const gap of ["\n\n", "\n- ", "\n1. ", "\n| Trace |\n|---|\n"]) {
			expect(compare(`Provider orion${gap}abc / def. Provider nova in ghi / jkl.`)).toBe(false)
		}
	})
	it("credits inspecting both sides separately from naming both values", () => {
		const row = score("provider", {
			...observed,
			answer: "The provider differs between abc / def and ghi / jkl.",
		})
		expect(row).toMatchObject({ pairInspected: true, correct: false })
	})
	it("charges a capture against the wrong target and the telemetry-only control", () => {
		expect(score("batch", observed).unnecessaryCaptures).toBe(2)
		expect(score("visible", observed).unnecessaryCaptures).toBe(2)
	})
	it("does not turn a guess into evidence or absent pricing into a free run", () => {
		const guess = score("provider", {
			answer: observed.answer,
			report: observed.answer,
			durationMs: 500,
			enabled: false,
			proposed: false,
			turns: [],
		})
		expect(guess).toMatchObject({
			correct: false,
			namedCause: true,
			supported: false,
			costMicrousd: null,
		})
		const [baseline, enabled] = summarize([guess, score("provider", observed)])
		expect(baseline).toMatchObject({ trials: 1, correct: 0, costMicrousd: null, captures: 0 })
		expect(enabled).toMatchObject({ trials: 1, correct: 1, captures: 2 })
	})
})
