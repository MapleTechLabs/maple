/**
 * Alert flow backtests, pure: breach episodes from a rule's recorded checks (folded with the
 * rule's own hysteresis), and a replay of each episode through a flow with the node decisions
 * in `./flows`. Nothing here sends, waits or queries; the service reads checks and deploys.
 */
import type { AlertFlowGraph, AlertFlowNode, AlertFlowNodeOf } from "@maple/domain/alert-flows"
import { isAlertFlowIncidentKind } from "@maple/domain/alert-flows"
import type { AlertSeverity } from "@maple/domain/http/alerts"
import { ALERT_SEVERITY_RANK } from "@maple/domain/http/alerts"
import { Number as Num, Array as Arr, Option, Order, Record as Rec, String as Str } from "effect"
import {
	type FlowRunContext,
	type FlowToken,
	type FlowTokenState,
	type SignalState,
	decideCorrelate,
	decideWait,
	evaluateCondition,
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
	/** The rule's group-by attributes; with exactly one, runs label the group with it, as live. */
	readonly groupBy?: ReadonlyArray<string> | null
}

/** One incident the rule would have opened on its own for a group. */
export interface BreachEpisode {
	readonly ruleId: string
	readonly groupKey: string
	readonly startMs: number
	/** When the rule recovered; null when it was still breaching at the last check. */
	readonly endMs: number | null
	/** Highest tier and value over the whole episode. */
	readonly severity: AlertSeverity
	readonly peakValue: number | null
	/** The opening check's tier and value: what a live run's trigger context holds. */
	readonly openSeverity: AlertSeverity
	readonly openValue: number | null
	readonly labels: Readonly<Record<string, string>>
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
	a === null ? b : b === null ? a : Num.ReducerMax.combine(a, b)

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
	const groupBy = policy.groupBy ?? []
	const label = groupBy.length === 1 ? groupBy[0] : undefined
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
							openSeverity: active,
							openValue: check.observedValue,
							labels: label === undefined ? {} : { [label]: check.groupKey },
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
	/** The checks cover time up to here; a step due later stays pending. */
	readonly observedThroughMs: number
	readonly maxEpisodes?: number
}

export interface BacktestOutcome {
	/** Runs the flow would have started (trigger episodes, one per group at a time). */
	readonly runs: number
	/** Runs that reached a notify, page or status page node. */
	readonly incidentsOpened: number
	/** Incidents the signal rules would open on their own. */
	readonly ruleIncidents: number
	/** Runs with a step still due after the checks end; neither stopped nor counted as acting. */
	readonly incomplete: number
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
	/** A step was still due after the checks end. */
	readonly incomplete: boolean
	/** When the run ended and freed its group; infinite while it still has work or an open incident. */
	readonly endMs: number
}

const NOTES = {
	gather: "Gather nodes were not run; branches reading gather counts saw no value.",
	investigate:
		"Investigations were not run: every run reaching an investigate node took its diagnosis output.",
	diagnosisBranch: "Branch paths reading diagnosis fields never matched, since no investigation ran.",
	deployUnknown: "Deploys could not be read, so deploy gates passed every run.",
	maintenance: "Maintenance windows are not replayed: maintenance gates passed every run.",
	silence: "Silences are not replayed: silence gates passed every run.",
	unacknowledged: "Acknowledgements are not replayed, so unacknowledged-incident paths never started.",
	repeated:
		"Repeated-incident paths are approximated: each run checks the count once, when it opens its incident, while live runs check again as long as it stays open.",
} as const

const incompleteNote = (count: number) =>
	`${count} run${count === 1 ? " was" : "s were"} still under way when the checks end, with a step due later; ${count === 1 ? "it is" : "they are"} counted as incomplete, not as acting or stopping.`

const DIAGNOSIS_FIELD = /^diagnosis\./u

const readsDiagnosis = (path: AlertFlowNodeOf<"branch">["paths"][number]): boolean =>
	Arr.some(path.when, (condition) => DIAGNOSIS_FIELD.test(condition.field))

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

/** An episode breaching at `atMs`; one that ended at `atMs` has recovered. */
const activeAt = (episode: BreachEpisode, atMs: number): boolean =>
	episode.startMs <= atMs && (episode.endMs === null || episode.endMs > atMs)

/**
 * When a rule's breach began at `atMs`, as the live runner reads `signal_since`: the run's group,
 * else (unless groups must match) the earliest breaching group of that rule.
 */
const breachedSinceAt = (
	episodes: ReadonlyArray<BreachEpisode>,
	ruleId: string,
	groupKey: string,
	sameGroup: boolean,
	atMs: number,
): number | null => {
	const active = Arr.filter(episodes, (e) => e.ruleId === ruleId && activeAt(e, atMs))
	const exact = Arr.findFirst(active, (e) => e.groupKey === groupKey)
	if (Option.isSome(exact)) return exact.value.startMs
	if (sameGroup || !Arr.isReadonlyArrayNonEmpty(active)) return null
	return Num.ReducerMin.combineAll(Arr.map(active, (e) => e.startMs))
}

/** The episode `breachedSinceAt` counts: the run's own group, else (unmatched) the earliest active one. */
const breachingEpisodeAt = (
	episodes: ReadonlyArray<BreachEpisode>,
	ruleId: string,
	groupKey: string,
	sameGroup: boolean,
	atMs: number,
): Option.Option<BreachEpisode> => {
	const active = Arr.filter(episodes, (e) => e.ruleId === ruleId && activeAt(e, atMs))
	const exact = Arr.findFirst(active, (e) => e.groupKey === groupKey)
	if (Option.isSome(exact) || sameGroup) return exact
	return Arr.head(
		Arr.sort(
			active,
			Order.mapInput(Order.Number, (e: BreachEpisode) => e.startMs),
		),
	)
}

interface ReplayEnv {
	readonly graph: AlertFlowGraph
	readonly episodes: ReadonlyArray<BreachEpisode>
	readonly deploys: ReadonlyArray<BacktestDeploy> | null
	readonly cutoffMs: number
	/** When earlier runs of this flow opened incidents, for `repeated` lifecycle nodes. */
	readonly incidentTimes: ReadonlyArray<number>
	readonly note: (note: string) => void
}

type Decision =
	| { readonly port: string; readonly atMs: number }
	| { readonly end: string }
	| { readonly pending: true }

const PENDING: Decision = { pending: true }

/** One run, from the trigger episode to every path's end or the end of the checks. */
const replayRun = (env: ReplayEnv, signalNodeId: string, trigger: BreachEpisode): RunTrace => {
	const { graph, cutoffMs } = env
	let state: FlowTokenState = startTokens(signalNodeId, trigger.startMs)
	// Live runs snapshot the opening check, not what the episode later peaked at.
	let context: FlowRunContext = {
		trigger: {
			signalNodeId,
			value: trigger.openValue,
			severity: trigger.openSeverity,
			groupKey: trigger.groupKey,
			labels: trigger.labels,
		},
		signals: { [signalNodeId]: { value: trigger.openValue } },
		gather: {},
		diagnosis: null,
	}
	const reached = new Set<string>()
	const edges: Array<number> = []
	const stops: Array<{ nodeId: string; port: string }> = []
	let incidentAtMs: number | null = null
	let lastMs = trigger.startMs
	let incomplete = false
	let lifecycleStarted = false

	const decide = (node: AlertFlowNode, token: FlowToken): Decision => {
		const at = token.enteredAtMs
		switch (node.kind) {
			case "signal":
			case "incident_event":
				return { port: "out", atMs: at }
			case "correlate": {
				const sameGroup = Arr.isReadonlyArrayNonEmpty(node.match_groups_on)
				const inputs = Arr.flatMap(predecessors(graph, node.id), (id) => {
					const input = nodeById(graph, id)
					return input?.kind === "signal" ? [input] : []
				})
				const ruleIds = new Set<string>(Arr.map(inputs, (input) => input.rule_id))
				const deadline = Num.sum(trigger.startMs, Num.multiply(node.within_minutes, 60_000))
				// Inputs only change at episode boundaries: decide at each one up to the deadline.
				const boundaries = Arr.flatMap(env.episodes, (e) =>
					ruleIds.has(e.ruleId) ? (e.endMs === null ? [e.startMs] : [e.startMs, e.endMs]) : [],
				)
				const times = Arr.sort(
					Arr.dedupe(
						Arr.filter(
							[at, deadline, ...boundaries],
							(t) => t >= at && t <= Num.ReducerMax.combine(at, deadline) && t <= cutoffMs,
						),
					),
					Order.Number,
				)
				const decisions = Arr.flatMap(times, (t) => {
					const states = Arr.map(inputs, (input): SignalState => ({
						nodeId: input.id,
						breachedSinceMs: breachedSinceAt(
							env.episodes,
							input.rule_id,
							trigger.groupKey,
							sameGroup,
							t,
						),
					}))
					const decision = decideCorrelate(node, states, trigger.startMs, t)
					return decision.kind === "take" ? [{ port: decision.port, atMs: t }] : []
				})
				const first = Arr.head(decisions)
				if (Option.isSome(first) && first.value.port === "met") {
					// Branches read each correlated signal's value, as a live run records them when met.
					const met = first.value.atMs
					const values = Arr.flatMap(inputs, (input) =>
						Option.match(
							breachingEpisodeAt(env.episodes, input.rule_id, trigger.groupKey, sameGroup, met),
							{
								onNone: () => [],
								onSome: (e) => [[input.id, { value: e.openValue }] as const],
							},
						),
					)
					context = { ...context, signals: { ...context.signals, ...Rec.fromEntries(values) } }
				}
				return Option.getOrElse(first, (): Decision => PENDING)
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
									deploy.atMs >= Num.subtract(at, Num.multiply(withinMinutes, 60_000)),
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
				const untilMs = Num.sum(at, Num.multiply(node.minutes, 60_000))
				if (untilMs > cutoffMs) return PENDING
				// The episode that started the run, as live: one that recovered and came back gets its own run.
				const stillBreaching = activeAt(trigger, untilMs)
				const decision = decideWait(node, at, untilMs, stillBreaching)
				return { port: decision.kind === "take" ? decision.port : "out", atMs: untilMs }
			}
			case "gather":
				env.note(NOTES.gather)
				return { port: "out", atMs: at }
			case "investigate":
				env.note(NOTES.investigate)
				return { port: "diagnosis", atMs: at }
			case "branch": {
				// Paths in order: one that needs the (unsimulated) diagnosis never matches.
				const taken = Arr.findFirst(node.paths, (path) => {
					if (!readsDiagnosis(path))
						return Arr.every(path.when, (condition) => evaluateCondition(context, condition))
					env.note(NOTES.diagnosisBranch)
					return false
				})
				return {
					port: Option.match(taken, { onNone: () => "otherwise", onSome: (path) => path.id }),
					atMs: at,
				}
			}
			case "notify":
			case "page":
			case "status_page":
				if (incidentAtMs === null) incidentAtMs = at
				return { port: "out", atMs: at }
			case "end":
				return { end: node.outcome }
		}
	}

	/** The incident closes once the trigger recovers (no sooner than it opened); null while it breaches. */
	const incidentCloseMs = (openedAtMs: number): number | null => {
		if (trigger.endMs === null) return null
		const closeMs = Num.ReducerMax.combine(openedAtMs, trigger.endMs)
		return closeMs <= cutoffMs ? closeMs : null
	}

	/** Lifecycle paths hang off the run's incident: resolve and repeats replay, acks do not. */
	const startLifecycle = (openedAtMs: number) => {
		for (const node of graph.nodes) {
			if (node.kind !== "incident_event") continue
			const event = node.event
			if (event.type === "unacknowledged") env.note(NOTES.unacknowledged)
			const closeMs = incidentCloseMs(openedAtMs)
			if (event.type === "resolved" && closeMs !== null)
				state = startLifecycleToken(state, node.id, closeMs)
			if (event.type === "repeated") {
				env.note(NOTES.repeated)
				const since = Num.subtract(openedAtMs, Num.multiply(event.within_minutes, 60_000))
				const earlier = Arr.filter(env.incidentTimes, (t) => t >= since && t <= openedAtMs).length
				if (Num.increment(earlier) >= event.count)
					state = startLifecycleToken(state, node.id, openedAtMs)
			}
		}
	}

	// Each node runs at most once per run, so the walk is bounded by the node count.
	const bound = Num.sum(Num.multiply(graph.nodes.length, 2), 2)
	for (let step = 0; step < bound; step = Num.increment(step)) {
		const token = earliest(state.tokens)
		if (token === undefined) {
			if (lifecycleStarted || incidentAtMs === null) break
			lifecycleStarted = true
			startLifecycle(incidentAtMs)
			continue
		}
		if (token.wakeAtMs > cutoffMs) {
			incomplete = true
			break
		}
		const node = nodeById(graph, token.nodeId)
		if (node === undefined) {
			state = { ...state, tokens: Arr.filter(state.tokens, (t) => t !== token) }
			continue
		}
		reached.add(node.id)
		const decision = decide(node, token)
		if ("pending" in decision) {
			incomplete = true
			break
		}
		if ("end" in decision) {
			stops.push({ nodeId: node.id, port: decision.end })
			state = takePort(graph, state, node.id, "", token.enteredAtMs)
			continue
		}
		lastMs = Num.ReducerMax.combine(lastMs, decision.atMs)
		const outgoing = edgeIndexesFrom(graph, node.id, decision.port)
		if (Arr.isReadonlyArrayEmpty(outgoing) && !isAlertFlowIncidentKind(node.kind))
			stops.push({ nodeId: node.id, port: decision.port })
		edges.push(...outgoing)
		state = takePort(graph, state, node.id, decision.port, decision.atMs)
	}
	const closeMs = incidentAtMs === null ? lastMs : incidentCloseMs(incidentAtMs)
	return {
		reached,
		edges,
		stops,
		incidentAtMs,
		incomplete,
		endMs:
			incomplete || closeMs === null
				? Number.POSITIVE_INFINITY
				: Num.ReducerMax.combine(lastMs, closeMs),
	}
}

const countBy = <A>(items: ReadonlyArray<A>, key: (a: A) => string): ReadonlyMap<string, number> => {
	const counts = new Map<string, number>()
	for (const item of items) counts.set(key(item), Num.increment(counts.get(key(item)) ?? 0))
	return counts
}

/**
 * Replays every trigger episode through the flow. A flow holds one active run per group, as the
 * engine does: a breach on a group whose run has not ended joins it instead of starting another.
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

	const runEnds = new Map<string, number>()
	const incidentTimes: Array<number> = []
	const traces: Array<RunTrace> = []
	const replayed = Arr.take(sorted, maxEpisodes)
	const run = (episode: BreachEpisode, signalId: string) => {
		const trace = replayRun(
			{
				graph,
				episodes: sorted,
				deploys: input.deploys,
				cutoffMs: input.observedThroughMs,
				incidentTimes,
				note,
			},
			signalId,
			episode,
		)
		runEnds.set(episode.groupKey, trace.endMs)
		if (trace.incidentAtMs !== null) incidentTimes.push(trace.incidentAtMs)
		traces.push(trace)
		return trace
	}
	for (const episode of replayed) {
		const signal = Arr.findFirst(
			graph.nodes,
			(node) => node.kind === "signal" && node.rule_id === episode.ruleId,
		)
		if (Option.isNone(signal)) continue
		// A run deciding at the same instant the episode opens still holds the group.
		if (episode.startMs <= (runEnds.get(episode.groupKey) ?? Number.NEGATIVE_INFINITY)) continue
		let current = episode
		let trace = run(episode, signal.value.id)
		// As live: a newer episode of the trigger, still breaching when the run ends, starts its own run then.
		for (;;) {
			const endMs = trace.endMs
			const from = current
			const next = Arr.findLast(
				replayed,
				(later) =>
					later.ruleId === from.ruleId &&
					later.groupKey === from.groupKey &&
					later.startMs > from.startMs &&
					later.startMs <= endMs &&
					(later.endMs === null || later.endMs > endMs),
			)
			if (Option.isNone(next)) break
			note(
				"A breach that came back while an earlier run of its group was still going is replayed from its own start; live starts it when the earlier run ends.",
			)
			current = next.value
			trace = run(next.value, signal.value.id)
		}
	}

	const incomplete = Arr.filter(traces, (trace) => trace.incomplete).length
	if (incomplete > 0) note(incompleteNote(incomplete))
	const reachedCounts = countBy(
		Arr.flatMap(traces, (trace) => Array.from(trace.reached)),
		(id) => id,
	)
	const edgeCounts = countBy(
		Arr.flatMap(traces, (trace) => trace.edges),
		String,
	)
	const stopCounts = countBy(
		Arr.flatMap(traces, (trace) => (trace.incidentAtMs === null && !trace.incomplete ? trace.stops : [])),
		(stop) => `${stop.nodeId}\u0000${stop.port}`,
	)
	return {
		runs: traces.length,
		incidentsOpened: incidentTimes.length,
		ruleIncidents: input.episodes.length,
		incomplete,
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
