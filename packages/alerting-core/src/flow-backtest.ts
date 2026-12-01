/**
 * Alert flow backtests, pure: breach episodes from a rule's recorded checks (folded with the
 * rule's own hysteresis), and a replay of each episode through a flow with the node decisions
 * in `./flows`. Nothing here sends, waits or queries; the service reads checks and deploys.
 */
import type { AlertFlowGraph, AlertFlowNode, AlertFlowNodeOf } from "@maple/domain/alert-flows"
import { isAlertFlowIncidentKind } from "@maple/domain/alert-flows"
import type { AlertSeverity } from "@maple/domain/http"
import { ALERT_SEVERITY_RANK } from "@maple/domain/http"
import { Array as Arr, Option, Order, Record as Rec, String as Str } from "effect"
import {
	type FlowRunContext,
	type FlowToken,
	type FlowTokenState,
	type SignalState,
	decideBranch,
	decideCorrelate,
	decideWait,
	firstHoldingGate,
	nodeById,
	parseEdge,
	predecessors,
	startLifecycleToken,
	startTokens,
	takePort,
} from "./flows"
import { appendTick, encodeTick, resolveActiveSeverity, type TieredHysteresisPolicy } from "./tiers"

export const MAX_BACKTEST_DAYS = 14
export const DEFAULT_BACKTEST_DAYS = 7
/** Runs replayed at most; later episodes still count toward `ruleIncidents`. */
export const MAX_BACKTEST_EPISODES = 500

// ---- Breach episodes ---------------------------------------------------------------------------

export interface BacktestCheck {
	readonly ruleId: string
	readonly groupKey: string
	readonly timestampMs: number
	/** `breached`, `healthy`, `skipped` or `error`; only the first two move the hysteresis. */
	readonly status: string
	/** Highest tier the check breached, `""` when none was recorded. */
	readonly level: string
	readonly observedValue: number | null
}

export interface BacktestRulePolicy {
	readonly ruleId: string
	readonly consecutiveBreachesRequired: number
	/** M in "N of the last M checks"; null is N in a row. */
	readonly breachesOutOf: number | null
	readonly consecutiveHealthyRequired: number
	/** The tier a breach with no recorded level counts at. */
	readonly severity: AlertSeverity
}

/** One incident the rule would have opened on its own for a group. */
export interface BreachEpisode {
	readonly ruleId: string
	readonly groupKey: string
	readonly startMs: number
	/** When the rule recovered; null when it was still breaching at the last check. */
	readonly endMs: number | null
	readonly severity: AlertSeverity
	readonly peakValue: number | null
}

const SEVERITIES: ReadonlyArray<AlertSeverity> = ["warning", "critical"]

const breachTick = (level: AlertSeverity): number =>
	encodeTick(
		level === "critical"
			? [
					{ severity: "critical", status: "breach" },
					{ severity: "warning", status: "breach" },
				]
			: [{ severity: "warning", status: "breach" }],
	)

/** A check as a tier tick, or null for one that does not count (skipped, failed). */
const tickOf = (check: BacktestCheck, fallback: AlertSeverity): number | null => {
	if (check.status === "healthy") return 0
	if (check.status !== "breached") return null
	return breachTick(check.level === "critical" || check.level === "warning" ? check.level : fallback)
}

const higher = (a: AlertSeverity, b: AlertSeverity): AlertSeverity =>
	ALERT_SEVERITY_RANK[a] >= ALERT_SEVERITY_RANK[b] ? a : b

const peak = (a: number | null, b: number | null): number | null =>
	a === null ? b : b === null ? a : Math.max(a, b)

const byTimestamp = Order.mapInput(Order.Number, (check: BacktestCheck) => check.timestampMs)

interface EpisodeFold {
	readonly episodes: ReadonlyArray<BreachEpisode>
	readonly history: ReadonlyArray<number>
	readonly active: AlertSeverity | null
	readonly open: BreachEpisode | null
}

const EMPTY_FOLD: EpisodeFold = { episodes: [], history: [], active: null, open: null }

const groupEpisodes = (
	checks: ReadonlyArray<BacktestCheck>,
	policy: BacktestRulePolicy,
	tiered: TieredHysteresisPolicy,
): ReadonlyArray<BreachEpisode> => {
	const folded = Arr.reduce(Arr.sort(checks, byTimestamp), EMPTY_FOLD, (fold, check): EpisodeFold => {
		const tick = tickOf(check, policy.severity)
		if (tick === null) return fold
		const history = appendTick(fold.history, tick, tiered)
		const active = resolveActiveSeverity(history, SEVERITIES, fold.active, tiered)
		const open = fold.open
		if (active === null)
			return open === null
				? { ...fold, history, active }
				: {
						episodes: Arr.append(fold.episodes, { ...open, endMs: check.timestampMs }),
						history,
						active,
						open: null,
					}
		return {
			...fold,
			history,
			active,
			open:
				open === null
					? {
							ruleId: policy.ruleId,
							groupKey: check.groupKey,
							startMs: check.timestampMs,
							endMs: null,
							severity: active,
							peakValue: check.observedValue,
						}
					: {
							...open,
							severity: higher(open.severity, active),
							peakValue: peak(open.peakValue, check.observedValue),
						},
		}
	})
	return folded.open === null ? folded.episodes : Arr.append(folded.episodes, folded.open)
}

/** The incidents a rule would open on its own, one per breach episode per group. */
export const breachEpisodes = (
	checks: ReadonlyArray<BacktestCheck>,
	policy: BacktestRulePolicy,
): ReadonlyArray<BreachEpisode> => {
	const tiered: TieredHysteresisPolicy = {
		breachesToOpen: policy.consecutiveBreachesRequired,
		breachWindow: policy.breachesOutOf ?? policy.consecutiveBreachesRequired,
		healthyToResolve: policy.consecutiveHealthyRequired,
	}
	const groups = Arr.groupBy(
		Arr.filter(checks, (check) => check.ruleId === policy.ruleId),
		(check) => check.groupKey,
	)
	return Arr.sort(
		Arr.flatMap(Rec.values(groups), (group) => groupEpisodes(group, policy, tiered)),
		Order.mapInput(Order.Number, (episode: BreachEpisode) => episode.startMs),
	)
}

// ---- Replay ------------------------------------------------------------------------------------

export interface BacktestDeploy {
	readonly serviceName: string
	/** When the new version served its first span. */
	readonly atMs: number
}

export interface BacktestInput {
	readonly graph: AlertFlowGraph
	/** Episodes of every rule the flow's signal nodes read. */
	readonly episodes: ReadonlyArray<BreachEpisode>
	/** New service versions in the window; null when they could not be read. */
	readonly deploys: ReadonlyArray<BacktestDeploy> | null
	readonly maxEpisodes?: number
}

export interface BacktestOutcome {
	/** Runs the flow would have started (trigger episodes, one per group at a time). */
	readonly runs: number
	/** Runs that reached a notify, page or status page node. */
	readonly incidentsOpened: number
	/** Incidents the signal rules would open on their own. */
	readonly ruleIncidents: number
	readonly nodes: ReadonlyArray<{ readonly nodeId: string; readonly reached: number }>
	readonly edges: ReadonlyArray<{ readonly from: string; readonly to: string; readonly count: number }>
	/** Where runs that never acted stopped: a port leading nowhere, or an end node (its outcome). */
	readonly stopped: ReadonlyArray<{
		readonly nodeId: string
		readonly port: string
		readonly count: number
	}>
	/** What could not be simulated, in plain words. */
	readonly notes: ReadonlyArray<string>
}

interface RunTrace {
	readonly reached: ReadonlySet<string>
	/** Indexes into `graph.edges`, once per traversal. */
	readonly edges: ReadonlyArray<number>
	readonly stops: ReadonlyArray<{ readonly nodeId: string; readonly port: string }>
	readonly incidentAtMs: number | null
}

const NOTES = {
	gather: "Gather nodes were not run; branches reading gather counts saw no value.",
	investigate:
		"Investigations were not run: every run reaching an investigate node took its diagnosis output.",
	diagnosisBranch:
		"Branches reading diagnosis fields took their otherwise path, since no investigation ran.",
	deployUnknown: "Deploys could not be read, so deploy gates passed every run.",
	maintenance: "Maintenance windows are not replayed: maintenance gates passed every run.",
	silence: "Silences are not replayed: silence gates passed every run.",
	unacknowledged: "Acknowledgements are not replayed, so unacknowledged-incident paths never started.",
} as const

const DIAGNOSIS_FIELD = /^diagnosis\./u

const readsDiagnosis = (node: AlertFlowNodeOf<"branch">): boolean =>
	Arr.some(node.paths, (path) => Arr.some(path.when, (condition) => DIAGNOSIS_FIELD.test(condition.field)))

const edgeIndexesFrom = (graph: AlertFlowGraph, nodeId: string, port: string): ReadonlyArray<number> =>
	Arr.flatMap(graph.edges, (edge, index) => {
		const parsed = parseEdge(edge)
		return parsed.from === nodeId && parsed.port === port ? [index] : []
	})

const earliest = (tokens: ReadonlyArray<FlowToken>): FlowToken | undefined =>
	Option.getOrUndefined(
		Arr.head(
			Arr.sort(
				tokens,
				Order.mapInput(Order.Number, (token: FlowToken) => token.wakeAtMs),
			),
		),
	)

interface ReplayEnv {
	readonly graph: AlertFlowGraph
	readonly episodes: ReadonlyArray<BreachEpisode>
	readonly deploys: ReadonlyArray<BacktestDeploy> | null
	/** When earlier runs of this flow opened incidents, for `repeated` lifecycle nodes. */
	readonly incidentTimes: ReadonlyArray<number>
	readonly note: (note: string) => void
}

type Decision = { readonly port: string; readonly atMs: number } | { readonly end: string }

/** The other signal's episode a correlate would have seen for this run, if any. */
const correlatedEpisode = (
	env: ReplayEnv,
	ruleId: string,
	trigger: BreachEpisode,
	windowMs: number,
	sameGroup: boolean,
): BreachEpisode | undefined =>
	Option.getOrUndefined(
		Arr.head(
			Arr.sort(
				Arr.filter(
					env.episodes,
					(e) =>
						e.ruleId === ruleId &&
						(!sameGroup || e.groupKey === trigger.groupKey) &&
						e.startMs <= trigger.startMs + windowMs &&
						(e.endMs === null || e.endMs >= trigger.startMs - windowMs),
				),
				Order.mapInput(Order.Number, (e: BreachEpisode) => Math.abs(e.startMs - trigger.startMs)),
			),
		),
	)

/** One run, from the trigger episode to every path's end. */
const replayRun = (env: ReplayEnv, signalNodeId: string, trigger: BreachEpisode): RunTrace => {
	const { graph } = env
	let state: FlowTokenState = startTokens(signalNodeId, trigger.startMs)
	let context: FlowRunContext = {
		trigger: {
			signalNodeId,
			value: trigger.peakValue,
			severity: trigger.severity,
			groupKey: trigger.groupKey,
			labels: {},
		},
		signals: { [signalNodeId]: { value: trigger.peakValue } },
		gather: {},
		diagnosis: null,
	}
	const reached = new Set<string>()
	const edges: Array<number> = []
	const stops: Array<{ nodeId: string; port: string }> = []
	let incidentAtMs: number | null = null
	let lifecycleStarted = false

	const decide = (node: AlertFlowNode, token: FlowToken): Decision => {
		const at = token.enteredAtMs
		switch (node.kind) {
			case "signal":
			case "incident_event":
				return { port: "out", atMs: at }
			case "correlate": {
				const windowMs = node.within_minutes * 60_000
				const inputs = Arr.flatMap(predecessors(graph, node.id), (id) => {
					const input = nodeById(graph, id)
					return input?.kind === "signal" ? [input] : []
				})
				const states = Arr.map(inputs, (input): SignalState => {
					if (input.id === signalNodeId)
						return { nodeId: input.id, breachedSinceMs: trigger.startMs }
					const other = correlatedEpisode(
						env,
						input.rule_id,
						trigger,
						windowMs,
						Arr.isReadonlyArrayNonEmpty(node.match_groups_on),
					)
					if (other !== undefined)
						context = {
							...context,
							signals: { ...context.signals, [input.id]: { value: other.peakValue } },
						}
					return { nodeId: input.id, breachedSinceMs: other?.startMs ?? null }
				})
				const deadline = trigger.startMs + windowMs
				const decision = decideCorrelate(node, states, trigger.startMs, deadline)
				const port = decision.kind === "take" ? decision.port : "not_met"
				const starts = Arr.flatMap(states, (s) =>
					s.breachedSinceMs === null ? [] : [s.breachedSinceMs],
				)
				return { port, atMs: port === "met" ? Math.max(at, ...starts) : deadline }
			}
			case "gate": {
				for (const condition of node.conditions) {
					if (condition.type === "deploy" && env.deploys === null) env.note(NOTES.deployUnknown)
					if (condition.type === "maintenance") env.note(NOTES.maintenance)
					if (condition.type === "silence") env.note(NOTES.silence)
				}
				const holding = firstHoldingGate(
					node,
					{
						deployInWindow: (serviceName, withinMinutes) =>
							Arr.some(
								env.deploys ?? [],
								(deploy) =>
									(serviceName === null || deploy.serviceName === serviceName) &&
									deploy.atMs <= at &&
									deploy.atMs >= at - withinMinutes * 60_000,
							),
						maintenanceOpen: false,
						silenced: false,
					},
					context,
					at,
				)
				return { port: holding === null ? "pass" : "suppressed", atMs: at }
			}
			case "wait": {
				const untilMs = at + node.minutes * 60_000
				const stillBreaching = trigger.endMs === null || trigger.endMs > untilMs
				const decision = decideWait(node, at, untilMs, stillBreaching)
				return { port: decision.kind === "take" ? decision.port : "out", atMs: untilMs }
			}
			case "gather":
				env.note(NOTES.gather)
				return { port: "out", atMs: at }
			case "investigate":
				env.note(NOTES.investigate)
				return { port: "diagnosis", atMs: at }
			case "branch":
				if (readsDiagnosis(node)) {
					env.note(NOTES.diagnosisBranch)
					return { port: "otherwise", atMs: at }
				}
				return { port: decideBranch(node, context), atMs: at }
			case "notify":
			case "page":
			case "status_page":
				if (incidentAtMs === null) incidentAtMs = at
				return { port: "out", atMs: at }
			case "end":
				return { end: node.outcome }
		}
	}

	/** Lifecycle paths hang off the run's incident: resolve and repeats replay, acks do not. */
	const startLifecycle = (openedAtMs: number) => {
		for (const node of graph.nodes) {
			if (node.kind !== "incident_event") continue
			const event = node.event
			if (event.type === "unacknowledged") env.note(NOTES.unacknowledged)
			if (event.type === "resolved" && trigger.endMs !== null)
				state = startLifecycleToken(state, node.id, trigger.endMs)
			if (event.type === "repeated") {
				const since = openedAtMs - event.within_minutes * 60_000
				const earlier = Arr.filter(env.incidentTimes, (t) => t >= since && t <= openedAtMs).length
				if (earlier + 1 >= event.count) state = startLifecycleToken(state, node.id, openedAtMs)
			}
		}
	}

	// Each node runs at most once per run, so the walk is bounded by the node count.
	const bound = graph.nodes.length * 2 + 2
	for (let step = 0; step < bound; step++) {
		const token = earliest(state.tokens)
		if (token === undefined) {
			if (lifecycleStarted || incidentAtMs === null) break
			lifecycleStarted = true
			startLifecycle(incidentAtMs)
			continue
		}
		const node = nodeById(graph, token.nodeId)
		if (node === undefined) {
			state = { ...state, tokens: Arr.filter(state.tokens, (t) => t !== token) }
			continue
		}
		reached.add(node.id)
		const decision = decide(node, token)
		if ("end" in decision) {
			stops.push({ nodeId: node.id, port: decision.end })
			state = takePort(graph, state, node.id, "", token.enteredAtMs)
			continue
		}
		const outgoing = edgeIndexesFrom(graph, node.id, decision.port)
		if (Arr.isReadonlyArrayEmpty(outgoing) && !isAlertFlowIncidentKind(node.kind))
			stops.push({ nodeId: node.id, port: decision.port })
		edges.push(...outgoing)
		state = takePort(graph, state, node.id, decision.port, decision.atMs)
	}
	return { reached, edges, stops, incidentAtMs }
}

const countBy = <A>(items: ReadonlyArray<A>, key: (a: A) => string): ReadonlyMap<string, number> => {
	const counts = new Map<string, number>()
	for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1)
	return counts
}

/**
 * Replays every trigger episode through the flow. A breach on a group that already has a run
 * under way joins that run, as the engine does, instead of starting another.
 */
export const replayFlow = (input: BacktestInput): BacktestOutcome => {
	const { graph } = input
	const notes: Array<string> = []
	const note = (text: string) => {
		if (!Arr.contains(notes, text)) notes.push(text)
	}
	const maxEpisodes = input.maxEpisodes ?? MAX_BACKTEST_EPISODES
	const sorted = Arr.sort(
		input.episodes,
		Order.mapInput(Order.Number, (episode: BreachEpisode) => episode.startMs),
	)
	if (sorted.length > maxEpisodes)
		note(
			`Replayed the first ${maxEpisodes} of ${sorted.length} breach episodes; later ones were not replayed.`,
		)

	const active: Array<{ readonly groupKey: string; readonly untilMs: number }> = []
	const incidentTimes: Array<number> = []
	const traces: Array<RunTrace> = []
	for (const episode of Arr.take(sorted, maxEpisodes)) {
		const signal = Arr.findFirst(
			graph.nodes,
			(node) => node.kind === "signal" && node.rule_id === episode.ruleId,
		)
		if (Option.isNone(signal)) continue
		const joins = Arr.some(
			active,
			(run) => run.groupKey === episode.groupKey && episode.startMs <= run.untilMs,
		)
		if (joins) continue
		active.push({ groupKey: episode.groupKey, untilMs: episode.endMs ?? Number.POSITIVE_INFINITY })
		const trace = replayRun(
			{ graph, episodes: sorted, deploys: input.deploys, incidentTimes, note },
			signal.value.id,
			episode,
		)
		if (trace.incidentAtMs !== null) incidentTimes.push(trace.incidentAtMs)
		traces.push(trace)
	}

	const reachedCounts = countBy(
		Arr.flatMap(traces, (trace) => Array.from(trace.reached)),
		(id) => id,
	)
	const edgeCounts = countBy(
		Arr.flatMap(traces, (trace) => trace.edges),
		String,
	)
	const stopCounts = countBy(
		Arr.flatMap(traces, (trace) => (trace.incidentAtMs === null ? trace.stops : [])),
		(stop) => `${stop.nodeId}\u0000${stop.port}`,
	)
	return {
		runs: traces.length,
		incidentsOpened: incidentTimes.length,
		ruleIncidents: input.episodes.length,
		nodes: Arr.map(graph.nodes, (node) => ({
			nodeId: node.id,
			reached: reachedCounts.get(node.id) ?? 0,
		})),
		edges: Arr.map(graph.edges, (edge, index) => ({
			from: edge.from,
			to: edge.to,
			count: edgeCounts.get(String(index)) ?? 0,
		})),
		stopped: Arr.map(Array.from(stopCounts), ([key, count]) => {
			const [nodeId, port = ""] = Str.split(key, "\u0000")
			return { nodeId, port, count }
		}),
		notes,
	}
}
