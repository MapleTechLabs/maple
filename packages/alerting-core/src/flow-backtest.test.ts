import { AlertFlowGraph } from "@maple/domain/alert-flows"
import { Array as Arr, Schema } from "effect"
import { describe, expect, test } from "vitest"
import {
	type BacktestCheck,
	type BacktestRulePolicy,
	type BreachEpisode,
	breachEpisodes,
	replayFlow,
} from "./flow-backtest"

const RULE_A = "0199a001-0000-7000-8000-000000000001"
const RULE_B = "0199a001-0000-7000-8000-000000000002"
const DEST = "0199a002-0000-7000-8000-000000000001"
const CHAIN = "0199a003-0000-7000-8000-000000000001"
const MIN = 60_000
const T0 = Date.UTC(2026, 10, 20, 12)
/** The checks run a day past every episode below. */
const END = T0 + 24 * 60 * MIN

const decode = Schema.decodeUnknownSync(AlertFlowGraph)

/** The mockup's flow: correlated signals, a deploy gate, a recheck, investigate, branch, two actions. */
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

const episode = (
	ruleId: string,
	startMin: number,
	endMin: number | null,
	groupKey = "checkout",
): BreachEpisode => ({
	ruleId,
	groupKey,
	startMs: T0 + startMin * MIN,
	endMs: endMin === null ? null : T0 + endMin * MIN,
	severity: "critical",
	peakValue: 0.2,
	openSeverity: "critical",
	openValue: 0.2,
	labels: {},
})

const edgeCount = (outcome: ReturnType<typeof replayFlow>, from: string, to: string) =>
	Arr.findFirst(outcome.edges, (edge) => edge.from === from && edge.to === to).pipe((found) =>
		found._tag === "Some" ? found.value.count : -1,
	)

const reached = (outcome: ReturnType<typeof replayFlow>, nodeId: string) =>
	Arr.findFirst(outcome.nodes, (node) => node.nodeId === nodeId).pipe((found) =>
		found._tag === "Some" ? found.value.reached : -1,
	)

describe("breachEpisodes", () => {
	const policy: BacktestRulePolicy = {
		ruleId: RULE_A,
		consecutiveBreachesRequired: 2,
		breachesOutOf: null,
		consecutiveHealthyRequired: 2,
		severity: "warning",
	}
	const checks = (groupKey: string, statuses: string): ReadonlyArray<BacktestCheck> =>
		Arr.map(Array.from(statuses), (code, index) => ({
			ruleId: RULE_A,
			groupKey,
			timestampMs: T0 + index * MIN,
			status: code === "B" ? "breached" : code === "H" ? "healthy" : "skipped",
			level: code === "B" ? "critical" : "",
			observedValue: code === "B" ? 10 + index : 1,
		}))

	test("ignores other rules' checks", () => {
		expect(breachEpisodes(checks("checkout", "BBB"), { ...policy, ruleId: RULE_B })).toEqual([])
	})
})

describe("replayFlow", () => {
	test("the mockup flow pages once for a correlated outage and notes what it did not simulate", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 20), episode(RULE_B, 2, 30)],
			deploys: [],
			observedThroughMs: END,
		})
		expect(outcome.runs).toBe(1)
		expect(outcome.incidentsOpened).toBe(1)
		expect(outcome.ruleIncidents).toBe(2)
		expect(edgeCount(outcome, "both.met", "gate")).toBe(1)
		expect(edgeCount(outcome, "confirm.holds", "inv")).toBe(1)
		expect(edgeCount(outcome, "route.otherwise", "page")).toBe(1)
		expect(edgeCount(outcome, "route.upstream", "tell_payments")).toBe(0)
		expect(edgeCount(outcome, "latency", "both")).toBe(0)
		expect(reached(outcome, "page")).toBe(1)
		expect(reached(outcome, "page_leads")).toBe(0)
		expect(outcome.stopped).toEqual([])
		expect(outcome.notes).toEqual([
			"Investigations were not run: every run reaching an investigate node took its diagnosis output.",
			"Branch paths reading diagnosis fields never matched, since no investigation ran.",
			"Acknowledgements are not replayed, so unacknowledged-incident paths never started.",
		])
	})
})
