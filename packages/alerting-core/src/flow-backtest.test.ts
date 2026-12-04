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

	test("opens after N breaches in a row and closes after R healthy checks, per group", () => {
		const found = breachEpisodes([...checks("checkout", "HBBBHSHBH"), ...checks("cart", "BBB")], policy)
		expect(found).toEqual([
			{
				ruleId: RULE_A,
				groupKey: "cart",
				startMs: T0 + MIN,
				endMs: null,
				severity: "critical",
				peakValue: 12,
				openSeverity: "critical",
				openValue: 11,
				labels: {},
			},
			{
				ruleId: RULE_A,
				groupKey: "checkout",
				startMs: T0 + 2 * MIN,
				// A skipped check does not count toward recovery.
				endMs: T0 + 6 * MIN,
				severity: "critical",
				peakValue: 13,
				openSeverity: "critical",
				openValue: 12,
				labels: {},
			},
		])
	})

	test("N of the last M checks opens on a breach that completes the count", () => {
		const found = breachEpisodes(checks("checkout", "BHBHH"), { ...policy, breachesOutOf: 3 })
		expect(Arr.map(found, (e) => [e.startMs - T0, (e.endMs ?? 0) - T0])).toEqual([[2 * MIN, 4 * MIN]])
	})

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

	test("a deploy of the gated service in the window suppresses the run", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 20), episode(RULE_B, 1, 30)],
			deploys: [
				{ serviceName: "checkout", atMs: T0 - 5 * MIN },
				{ serviceName: "cart", atMs: T0 },
			],
			observedThroughMs: END,
		})
		expect(outcome.incidentsOpened).toBe(0)
		expect(outcome.stopped).toEqual([{ nodeId: "gate", port: "suppressed", count: 1 }])
	})

	test("an episode that recovers during the wait stops on recovered", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 4), episode(RULE_B, 1, 30)],
			deploys: [],
			observedThroughMs: END,
		})
		expect(outcome.incidentsOpened).toBe(0)
		expect(outcome.stopped).toEqual([{ nodeId: "confirm", port: "recovered", count: 1 }])
	})

	test("signals too far apart do not correlate; each starts its own run", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 5), episode(RULE_B, 120, 130)],
			deploys: [],
			observedThroughMs: END,
		})
		expect(outcome.runs).toBe(2)
		expect(outcome.incidentsOpened).toBe(0)
		expect(outcome.stopped).toEqual([{ nodeId: "both", port: "not_met", count: 2 }])
	})

	test("deploys that could not be read pass the gate, with a note", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 20), episode(RULE_B, 2, 30)],
			deploys: null,
			observedThroughMs: END,
		})
		expect(outcome.incidentsOpened).toBe(1)
		expect(outcome.notes).toContain("Deploys could not be read, so deploy gates passed every run.")
	})

	test("caps the episodes it replays and says so", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 20, "a"), episode(RULE_A, 0, 20, "b"), episode(RULE_A, 0, 20, "c")],
			deploys: [],
			observedThroughMs: END,
			maxEpisodes: 2,
		})
		expect(outcome.runs).toBe(2)
		expect(outcome.ruleIncidents).toBe(3)
		expect(outcome.notes[0]).toBe(
			"Replayed the first 2 of 3 breach episodes; later ones were not replayed.",
		)
	})

	test("a resolved lifecycle node runs when the trigger recovers, and repeats count earlier incidents", () => {
		const simple = decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{ id: "tell", kind: "notify", destination_ids: [DEST], severity: "warning" },
				{ id: "resolved", kind: "incident_event", event: { type: "resolved" } },
				{ id: "summary", kind: "notify", destination_ids: [DEST], severity: "warning" },
				{
					id: "repeats",
					kind: "incident_event",
					event: { type: "repeated", count: 2, within_minutes: 60 },
				},
				{ id: "escalate", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "errors", to: "tell" },
				{ from: "resolved", to: "summary" },
				{ from: "repeats", to: "escalate" },
			],
		})
		const outcome = replayFlow({
			graph: simple,
			episodes: [episode(RULE_A, 0, 10), episode(RULE_A, 30, null)],
			deploys: [],
			observedThroughMs: END,
		})
		expect(outcome.runs).toBe(2)
		expect(outcome.incidentsOpened).toBe(2)
		expect(reached(outcome, "summary")).toBe(1)
		expect(reached(outcome, "escalate")).toBe(1)
	})

	const routed = (field: string, op: "gt" | "eq", value: number | string) =>
		decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{ id: "route", kind: "branch", paths: [{ id: "hot", when: [{ field, op, value }] }] },
				{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
				{ id: "tell", kind: "notify", destination_ids: [DEST], severity: "warning" },
			],
			edges: [
				{ from: "errors", to: "route" },
				{ from: "route.hot", to: "page" },
				{ from: "route.otherwise", to: "tell" },
			],
		})
	const ruleChecks = (groupKey: string, values: ReadonlyArray<number>): ReadonlyArray<BacktestCheck> =>
		Arr.map(values, (value, index) => ({
			ruleId: RULE_A,
			groupKey,
			timestampMs: T0 + index * MIN,
			status: "breached",
			level: "warning",
			observedValue: value,
		}))
	const singleBreach: BacktestRulePolicy = {
		ruleId: RULE_A,
		consecutiveBreachesRequired: 1,
		breachesOutOf: null,
		consecutiveHealthyRequired: 1,
		severity: "warning",
	}

	test("the opening check's value routes the run, not the episode's later peak", () => {
		const episodes = breachEpisodes(ruleChecks("checkout", [6, 12, 15]), singleBreach)
		const outcome = replayFlow({
			graph: routed("trigger.value", "gt", 10),
			episodes,
			deploys: [],
			observedThroughMs: END,
		})
		expect(reached(outcome, "page")).toBe(0)
		expect(reached(outcome, "tell")).toBe(1)
	})

	test("a branch on the other correlated signal reads that signal's opening value", () => {
		const graph = decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{ id: "latency", kind: "signal", rule_id: RULE_B },
				{ id: "both", kind: "correlate", mode: "all", within_minutes: 10, match_groups_on: [] },
				{
					id: "route",
					kind: "branch",
					paths: [{ id: "slow", when: [{ field: "signal.latency.value", op: "gt", value: 1 }] }],
				},
				{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
				{ id: "tell", kind: "notify", destination_ids: [DEST], severity: "warning" },
			],
			edges: [
				{ from: "errors", to: "both" },
				{ from: "latency", to: "both" },
				{ from: "both.met", to: "route" },
				{ from: "route.slow", to: "page" },
				{ from: "route.otherwise", to: "tell" },
			],
		})
		const outcome = replayFlow({
			graph,
			episodes: [episode(RULE_A, 0, 20), { ...episode(RULE_B, 1, 30), openValue: 1.4 }],
			deploys: [],
			observedThroughMs: END,
		})
		expect(reached(outcome, "page")).toBe(1)
		expect(reached(outcome, "tell")).toBe(0)
		// Unmatched groups: the other signal breaching only for payments still gives the checkout run
		// its value (the payments breach starts a run of its own, so both runs page).
		const crossGroup = replayFlow({
			graph,
			episodes: [episode(RULE_A, 0, 20), { ...episode(RULE_B, 1, 30, "payments"), openValue: 1.4 }],
			deploys: [],
			observedThroughMs: END,
		})
		expect(reached(crossGroup, "page")).toBe(2)
		expect(reached(crossGroup, "tell")).toBe(0)
	})

	test("a branch takes an earlier path that needs no diagnosis; a diagnosis path never matches", () => {
		const graph = decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{
					id: "route",
					kind: "branch",
					paths: [
						{ id: "high", when: [{ field: "trigger.value", op: "gt", value: 10 }] },
						{ id: "ours", when: [{ field: "diagnosis.classification", op: "neq", value: "x" }] },
					],
				},
				{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
				{ id: "tell", kind: "notify", destination_ids: [DEST], severity: "warning" },
				{ id: "other", kind: "notify", destination_ids: [DEST], severity: "warning" },
			],
			edges: [
				{ from: "errors", to: "route" },
				{ from: "route.high", to: "page" },
				{ from: "route.ours", to: "tell" },
				{ from: "route.otherwise", to: "other" },
			],
		})
		const high = replayFlow({
			graph,
			episodes: [{ ...episode(RULE_A, 0, 20), openValue: 12 }],
			deploys: [],
			observedThroughMs: END,
		})
		expect(reached(high, "page")).toBe(1)
		expect(high.notes).toEqual([])
		const low = replayFlow({
			graph,
			episodes: [{ ...episode(RULE_A, 0, 20), openValue: 3 }],
			deploys: [],
			observedThroughMs: END,
		})
		expect([reached(low, "page"), reached(low, "tell"), reached(low, "other")]).toEqual([0, 0, 1])
		expect(low.notes).toEqual([
			"Branch paths reading diagnosis fields never matched, since no investigation ran.",
		])
	})

	test("a rule grouped by one attribute labels the run's group with it", () => {
		const graph = routed("group.service.name", "eq", "checkout")
		const replay = (groupBy: ReadonlyArray<string>) =>
			replayFlow({
				graph,
				episodes: breachEpisodes(ruleChecks("checkout", [12]), { ...singleBreach, groupBy }),
				deploys: [],
				observedThroughMs: END,
			})
		expect(reached(replay(["service.name"]), "page")).toBe(1)
		// With two attributes the group key names no single label, as live.
		expect(reached(replay(["service.name", "deployment.environment"]), "page")).toBe(0)
	})

	test("breaches that start within the window but never overlap do not correlate", () => {
		const outcome = replayFlow({
			graph: outage,
			episodes: [episode(RULE_A, 0, 2), episode(RULE_B, 5, 8)],
			deploys: [],
			observedThroughMs: END,
		})
		expect(outcome.runs).toBe(1)
		expect(outcome.incidentsOpened).toBe(0)
		expect(outcome.stopped).toEqual([{ nodeId: "both", port: "not_met", count: 1 }])
	})

	test("a wait due after the checks end leaves the run incomplete, not acting or stopped", () => {
		const waited = decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{ id: "confirm", kind: "wait", minutes: 5, recheck: true },
				{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "errors", to: "confirm" },
				{ from: "confirm.holds", to: "page" },
			],
		})
		const outcome = replayFlow({
			graph: waited,
			episodes: [episode(RULE_A, 0, null)],
			deploys: [],
			observedThroughMs: T0 + 2 * MIN,
		})
		expect(outcome.runs).toBe(1)
		expect(outcome.incomplete).toBe(1)
		expect(outcome.incidentsOpened).toBe(0)
		expect(edgeCount(outcome, "confirm.holds", "page")).toBe(0)
		expect(outcome.stopped).toEqual([])
		expect(outcome.notes).toContain(
			"1 run was still under way when the checks end, with a step due later; it is counted as incomplete, not as acting or stopping.",
		)
	})

	test("a breach that comes back during a run's wait gets its own run when that run ends, as live", () => {
		const waited = decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{ id: "confirm", kind: "wait", minutes: 30, recheck: true },
				{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "errors", to: "confirm" },
				{ from: "confirm.holds", to: "page" },
			],
		})
		const outcome = replayFlow({
			graph: waited,
			// Recovers at 5 and comes back at 10, both inside the first run's 30 minute wait.
			episodes: [episode(RULE_A, 0, 5), episode(RULE_A, 10, null)],
			deploys: [],
			observedThroughMs: END,
		})
		expect(outcome.runs).toBe(2)
		expect(outcome.incidentsOpened).toBe(1)
		expect(outcome.stopped).toEqual([{ nodeId: "confirm", port: "recovered", count: 1 }])
	})

	test("a suppressed run frees its group for a later same-group trigger", () => {
		const gated = decode({
			nodes: [
				{ id: "errors", kind: "signal", rule_id: RULE_A },
				{ id: "latency", kind: "signal", rule_id: RULE_B },
				{
					id: "gate",
					kind: "gate",
					conditions: [{ type: "deploy", service_name: "checkout", within_minutes: 10 }],
				},
				{ id: "page", kind: "page", escalation_chain_id: CHAIN, severity: "critical" },
			],
			edges: [
				{ from: "errors", to: "gate" },
				{ from: "latency", to: "gate" },
				{ from: "gate.pass", to: "page" },
			],
		})
		const outcome = replayFlow({
			graph: gated,
			// Errors stays high past the latency breach; its run ended at the gate.
			episodes: [episode(RULE_A, 0, 60), episode(RULE_B, 15, 60)],
			deploys: [{ serviceName: "checkout", atMs: T0 - 5 * MIN }],
			observedThroughMs: END,
		})
		expect(outcome.runs).toBe(2)
		expect(outcome.incidentsOpened).toBe(1)
		expect(outcome.stopped).toEqual([{ nodeId: "gate", port: "suppressed", count: 1 }])
	})
})
