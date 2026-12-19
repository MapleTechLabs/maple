import {
	AlertFlowGraph,
	type AlertFlowNode,
	type AlertFlowNodeKind,
	type AlertFlowNodeOf,
} from "@maple/domain/alert-flows"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { describe, expect, test } from "vitest"
import {
	type FlowRunContext,
	decideBranch,
	decideInvestigate,
	describeNode,
	evaluateCondition,
	insideWeeklyWindow,
	flowRuleIds,
	startLifecycleToken,
	startTokens,
	summarizeFlow,
	takePort,
	validateFlowGraph,
	zonedDayHour,
} from "./flows"

const RULE_A = "0199a001-0000-7000-8000-000000000001"
const RULE_B = "0199a001-0000-7000-8000-000000000002"
const DEST = "0199a002-0000-7000-8000-000000000001"
const CHAIN = "0199a003-0000-7000-8000-000000000001"

const decode = Schema.decodeUnknownSync(AlertFlowGraph)

/** The mockup's flow: two correlated signals, a gate, a wait, investigate, branch, two actions. */
const outage = decode({
	nodes: [
		{ id: "errors", kind: "signal", rule_id: RULE_A },
		{ id: "latency", kind: "signal", rule_id: RULE_B },
		{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: [] },
		{
			id: "gate",
			kind: "gate",
			conditions: [{ type: "deploy", service_name: "checkout", within_minutes: 15 }],
		},
		{ id: "confirm", kind: "wait", minutes: 3, recheck: true },
		{
			id: "inv",
			kind: "investigate",
			timeout_minutes: 5,
			classify: { question: "Where is the fault?", choices: ["upstream_provider", "our_code"] },
		},
		{
			id: "route",
			kind: "branch",
			paths: [
				{
					id: "upstream",
					when: [{ field: "diagnosis.classification", op: "eq", value: "upstream_provider" }],
				},
			],
		},
		{ id: "tell_payments", kind: "notify", destination_ids: [DEST], severity: "warning" },
		{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
		{ id: "unacked", kind: "incident_event", event: { type: "unacknowledged", after_minutes: 15 } },
		{ id: "page_leads", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
	],
	edges: [
		{ from: "errors", to: "both" },
		{ from: "latency", to: "both" },
		{ from: "both.met", to: "gate" },
		{ from: "gate.pass", to: "confirm" },
		{ from: "confirm.holds", to: "inv" },
		{ from: "inv.diagnosis", to: "route" },
		{ from: "inv.timeout", to: "page" },
		{ from: "route.upstream", to: "tell_payments" },
		{ from: "route.otherwise", to: "page" },
		{ from: "unacked", to: "page_leads" },
	],
})

const context = (diagnosis: FlowRunContext["diagnosis"] = null): FlowRunContext => ({
	trigger: {
		signalNodeId: "errors",
		value: 0.087,
		severity: "critical",
		groupKey: "/api/pay",
		labels: { "http.route": "/api/pay" },
	},
	signals: { errors: { value: 0.087 } },
	gather: {},
	diagnosis,
})

const node = <K extends AlertFlowNodeKind>(id: string, kind: K): AlertFlowNodeOf<K> => {
	const isKind = (n: AlertFlowNode): n is AlertFlowNodeOf<K> => n.id === id && n.kind === kind
	return Option.getOrThrowWith(
		Arr.findFirst(outage.nodes, isKind),
		() => new Error(`fixture: ${id} is not ${kind}`),
	)
}

const codes = (graph: AlertFlowGraph) => Arr.map(validateFlowGraph(graph).issues, (issue) => issue.code)

describe("validateFlowGraph", () => {
	test("the mockup flow is valid", () => {
		expect(validateFlowGraph(outage).issues).toEqual([])
	})
})

describe("conditions", () => {
	test("numbers compare numerically and text matches without case", () => {
		const ctx = context({
			status: "diagnosed",
			confidence: "high",
			severity: "high",
			classification: "upstream_provider",
			headline: "Stripe API 502s",
			suspectedCause: "Upstream provider returning 502",
		})
		expect(evaluateCondition(ctx, { field: "trigger.value", op: "gt", value: 0.05 })).toBe(true)
		expect(evaluateCondition(ctx, { field: "diagnosis.headline", op: "contains", value: "stripe" })).toBe(
			true,
		)
		expect(
			evaluateCondition(ctx, { field: "group.http.route", op: "in", value: ["/api/pay", "/api/cart"] }),
		).toBe(true)
		expect(decideBranch(node("route", "branch"), ctx)).toBe("upstream")
	})
})

describe("node decisions", () => {
	const minute = 60_000

	test("investigate takes diagnosis when it lands by the limit, timeout otherwise, however late it is decided", () => {
		const inv = node("inv", "investigate")
		expect(decideInvestigate(inv, 0, minute, null)).toEqual({ kind: "wait", untilMs: 5 * minute })
		expect(decideInvestigate(inv, 0, minute, minute)).toEqual({ kind: "take", port: "diagnosis" })
		expect(decideInvestigate(inv, 0, 5 * minute, null)).toEqual({ kind: "take", port: "timeout" })
		// Decided at 7m: a diagnosis from 4m counts, one from 6m is past the cap.
		expect(decideInvestigate(inv, 0, 7 * minute, 4 * minute)).toEqual({ kind: "take", port: "diagnosis" })
		expect(decideInvestigate(inv, 0, 7 * minute, 6 * minute)).toEqual({ kind: "take", port: "timeout" })
	})
})

describe("tokens", () => {
	test("a merge runs its node once: timeout and otherwise both lead to page", () => {
		let state = startTokens("errors", 0)
		state = takePort(outage, state, "errors", "out", 0)
		state = takePort(outage, state, "both", "met", 0)
		state = takePort(outage, state, "gate", "pass", 0)
		state = takePort(outage, state, "confirm", "holds", 0)
		state = takePort(outage, state, "inv", "diagnosis", 0)
		state = takePort(outage, state, "route", "otherwise", 0)
		expect(Arr.map(state.tokens, (token) => token.nodeId)).toEqual(["page"])
		state = takePort(outage, state, "page", "out", 0)
		expect(state.tokens).toEqual([])
		// A late second arrival at page (say, a replayed timeout) does not queue it again.
		const again = takePort(
			outage,
			{ tokens: [{ nodeId: "inv", enteredAtMs: 0, wakeAtMs: 0 }], visited: state.visited },
			"inv",
			"timeout",
			0,
		)
		expect(again.tokens).toEqual([])
	})

	test("lifecycle paths start once", () => {
		const state = startLifecycleToken(startTokens("errors", 0), "unacked", 5)
		expect(startLifecycleToken(state, "unacked", 6).tokens).toHaveLength(2)
	})
})

describe("summary", () => {
	test("reads top to bottom, names ports where a node has several, and marks merges", () => {
		const text = summarizeFlow(outage, {
			rule: (id) => (id === RULE_A ? "Checkout errors" : "Payments p99"),
		})
		expect(Str.split(text, "\n")).toEqual([
			"errors: Checkout errors breaches",
			"  both: all its signals breach within 10m",
			"    [met] gate: unless checkout deployed in the last 15m",
			"      [pass] confirm: wait 3m and recheck",
			'        [holds] inv: investigate, up to 5m, asking "Where is the fault?"',
			"          [diagnosis] route: branch on diagnosis.classification is upstream_provider",
			`            [upstream] tell_payments: notify ${DEST} at warning`,
			`            [otherwise] page: page chain ${CHAIN} at critical`,
			"          [timeout] -> page (above)",
			"latency: Payments p99 breaches",
			"  -> both (above)",
			"unacked: when the incident is unacknowledged for 15m",
			`  page_leads: page chain ${CHAIN} at critical`,
		])
		expect(flowRuleIds(outage)).toEqual([RULE_A, RULE_B])
	})
})

describe("schedule gates (review)", () => {
	test("a zone alias reads in its own zone, and an unknown zone does not decode", () => {
		const at = Date.UTC(2026, 11, 1, 3)
		expect(zonedDayHour(at, "US/Pacific")).toEqual({ day: 1, hour: 19 })
		const gate = (zone: string) => ({
			nodes: [
				{ id: "s", kind: "signal", rule_id: RULE_A },
				{
					id: "g",
					kind: "gate",
					conditions: [
						{
							type: "schedule",
							time_zone: zone,
							days: [1],
							start_hour: 9,
							end_hour: 17,
							suppress_inside: false,
						},
					],
				},
			],
			edges: [{ from: "s", to: "g" }],
		})
		expect(() => decode(gate("Mars/Olympus_Mons"))).toThrow()
		expect(() => decode(gate("US/Pacific"))).not.toThrow()
	})

	test("a window that ends before it starts runs past midnight into the next day", () => {
		// Fridays 22:00 to 06:00: Friday 23:00 and Saturday 05:00 are inside, Saturday 07:00 is not.
		expect(insideWeeklyWindow([5], 22, 6, { day: 5, hour: 23 })).toBe(true)
		expect(insideWeeklyWindow([5], 22, 6, { day: 6, hour: 5 })).toBe(true)
		expect(insideWeeklyWindow([5], 22, 6, { day: 6, hour: 7 })).toBe(false)
		expect(insideWeeklyWindow([5], 22, 6, { day: 5, hour: 5 })).toBe(false)
		expect(insideWeeklyWindow([1, 2], 9, 17, { day: 2, hour: 16 })).toBe(true)
	})
})

describe("validation (review)", () => {
	test("a duplicated node id does not hide a loop", () => {
		const graph = decode({
			nodes: [
				{ id: "s", kind: "signal", rule_id: RULE_A },
				{ id: "s", kind: "signal", rule_id: RULE_B },
				{ id: "a", kind: "wait", minutes: 1, recheck: false },
				{ id: "b", kind: "wait", minutes: 1, recheck: false },
			],
			edges: [
				{ from: "s", to: "a" },
				{ from: "a", to: "b" },
				{ from: "b", to: "a" },
			],
		})
		expect(codes(graph)).toEqual(expect.arrayContaining(["duplicate_node_id", "cycle"]))
	})
})

describe("schedule summaries (review)", () => {
	test("name the days, so a Monday-only window reads differently from a weekday one", () => {
		const gate = (days: ReadonlyArray<number>) =>
			decode({
				nodes: [
					{ id: "s", kind: "signal", rule_id: RULE_A },
					{
						id: "g",
						kind: "gate",
						conditions: [
							{
								type: "schedule",
								time_zone: "Europe/Berlin",
								days,
								start_hour: 9,
								end_hour: 17,
								suppress_inside: false,
							},
						],
					},
				],
				edges: [{ from: "s", to: "g" }],
			}).nodes[1]
		const text = (days: ReadonlyArray<number>) => {
			const node = gate(days)
			return node === undefined ? "" : describeNode(node)
		}
		expect(text([1])).toBe("unless outside 9:00-17:00 Europe/Berlin on Mon")
		expect(text([1, 2, 3, 4, 5])).toBe(
			"unless outside 9:00-17:00 Europe/Berlin on Mon, Tue, Wed, Thu, Fri",
		)
	})
})
