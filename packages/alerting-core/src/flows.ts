/**
 * Alert flows, pure: graph validation, the sentence summary, and the decisions each node makes
 * from facts the engine reads. The engine (`@maple/backend` AlertFlowRunner) applies a plan with
 * a compare-and-set on the run's version, so each node runs at most once per run.
 */
import {
	type AlertFlowCondition,
	type AlertFlowEdge,
	type AlertFlowGraph,
	type AlertFlowNode,
	type AlertFlowNodeId,
	type AlertFlowNodeOf,
	alertFlowOutputPorts,
	isAlertFlowEntryKind,
	isAlertFlowIncidentKind,
} from "@maple/domain/alert-flows"
import type { AlertRuleId } from "@maple/primitives"
import { Number as Num, Array as Arr, DateTime, Option, Record as Rec, String as Str } from "effect"

// ---- Edges -------------------------------------------------------------------------------------

export interface ParsedEdge {
	readonly from: string
	readonly port: string
	readonly to: string
}

/** `gate.pass` -> (gate, pass); a bare id means `out`. */
export const parseEdge = (edge: AlertFlowEdge): ParsedEdge => {
	const [from, port = "out"] = Str.split(edge.from, ".")
	return { from, port, to: edge.to }
}

export const nodeById = (graph: AlertFlowGraph, id: string): AlertFlowNode | undefined =>
	Option.getOrUndefined(Arr.findFirst(graph.nodes, (node) => node.id === id))

const parsedEdges = (graph: AlertFlowGraph): ReadonlyArray<ParsedEdge> => Arr.map(graph.edges, parseEdge)

/** Targets wired to a node's port, in edge order. */
export const successors = (graph: AlertFlowGraph, nodeId: string, port: string): ReadonlyArray<string> =>
	Arr.flatMap(parsedEdges(graph), (edge) => (edge.from === nodeId && edge.port === port ? [edge.to] : []))

/** Nodes with an edge into this one, in edge order. */
export const predecessors = (graph: AlertFlowGraph, nodeId: string): ReadonlyArray<string> =>
	Arr.dedupe(Arr.flatMap(parsedEdges(graph), (edge) => (edge.to === nodeId ? [edge.from] : [])))

// ---- Validation --------------------------------------------------------------------------------

export type FlowIssueCode =
	| "duplicate_node_id"
	| "unknown_node"
	| "unknown_port"
	| "entry_has_input"
	| "no_signal"
	| "cycle"
	| "unreachable"
	| "correlate_input_not_signal"
	| "correlate_needs_inputs"
	| "incident_event_without_incident"
	| "duplicate_branch_path"
	| "unknown_field_node"
	| "bad_condition_value"
	| "duplicate_edge"

export interface FlowIssue {
	readonly code: FlowIssueCode
	readonly message: string
	readonly nodeId?: string
	readonly edge?: AlertFlowEdge
}

export interface FlowWarning {
	readonly code: "unwired_output" | "no_action"
	readonly message: string
	readonly nodeId?: string
	readonly port?: string
}

export interface FlowValidation {
	readonly issues: ReadonlyArray<FlowIssue>
	readonly warnings: ReadonlyArray<FlowWarning>
}

const FIELD_NODE_REF = /^(signal|gather)\.([a-z][a-z0-9_]{0,39})\./u

const conditionsOf = (node: AlertFlowNode): ReadonlyArray<AlertFlowCondition> => {
	if (node.kind === "branch") return Arr.flatMap(node.paths, (path) => path.when)
	if (node.kind === "gate")
		return Arr.flatMap(node.conditions, (c) => (c.type === "condition" ? [c.condition] : []))
	return []
}

const NUMERIC_OPS: ReadonlyArray<AlertFlowCondition["op"]> = ["gt", "gte", "lt", "lte"]

const quoteList = (values: ReadonlyArray<string>): string =>
	Arr.join(
		Arr.map(values, (value) => `"${value}"`),
		", ",
	)

/** Outputs that may stay unwired without a warning: their runs stopping there is the point. */
const quietlyUnwired = (node: AlertFlowNode, port: string): boolean =>
	(node.kind === "gate" && port === "suppressed") ||
	(node.kind === "correlate" && port === "not_met") ||
	(node.kind === "wait" && port === "recovered") ||
	isAlertFlowIncidentKind(node.kind) ||
	node.kind === "gather"

/** Every structural problem, so a person or an agent can fix them all in one pass. */
export const validateFlowGraph = (graph: AlertFlowGraph): FlowValidation => {
	const issues: Array<FlowIssue> = []
	const warnings: Array<FlowWarning> = []
	const ids = new Map<string, AlertFlowNode>()
	for (const node of graph.nodes) {
		if (ids.has(node.id))
			issues.push({
				code: "duplicate_node_id",
				nodeId: node.id,
				message: `Two nodes are named "${node.id}".`,
			})
		ids.set(node.id, node)
	}

	const seenEdges = new Set<string>()
	const valid: Array<ParsedEdge> = []
	for (const edge of graph.edges) {
		const parsed = parseEdge(edge)
		const key = `${parsed.from}.${parsed.port}->${parsed.to}`
		if (seenEdges.has(key)) {
			issues.push({
				code: "duplicate_edge",
				edge,
				message: `The edge ${edge.from} -> ${edge.to} is listed twice.`,
			})
			continue
		}
		seenEdges.add(key)
		const source = ids.get(parsed.from)
		const target = ids.get(parsed.to)
		if (source === undefined || target === undefined) {
			const missing = source === undefined ? parsed.from : parsed.to
			issues.push({
				code: "unknown_node",
				edge,
				nodeId: missing,
				message: `No node is named "${missing}".`,
			})
			continue
		}
		const ports = alertFlowOutputPorts(source)
		if (!Arr.contains(ports, parsed.port)) {
			issues.push({
				code: "unknown_port",
				edge,
				nodeId: source.id,
				message: Arr.isReadonlyArrayEmpty(ports)
					? `"${source.id}" is an end node and has no outputs.`
					: `"${source.id}" has no "${parsed.port}" output; it has ${quoteList(ports)}.`,
			})
			continue
		}
		if (isAlertFlowEntryKind(target.kind)) {
			issues.push({
				code: "entry_has_input",
				edge,
				nodeId: target.id,
				message: `"${target.id}" is a ${target.kind} node; it starts paths and takes no input.`,
			})
			continue
		}
		valid.push(parsed)
	}

	if (!Arr.some(graph.nodes, (node) => node.kind === "signal"))
		issues.push({ code: "no_signal", message: "A flow needs at least one signal node to start runs." })

	// Cycles: Kahn's algorithm over the valid edges.
	const indegree = new Map<string, number>(Arr.map(graph.nodes, (node) => [node.id, 0] as const))
	for (const edge of valid) indegree.set(edge.to, Num.increment(indegree.get(edge.to) ?? 0))
	// Seeded from the unique ids: a duplicated id must not be counted twice and hide a loop.
	const queue = Arr.flatMap([...indegree.entries()], ([id, degree]) => (degree === 0 ? [id] : []))
	let ordered = 0
	for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
		ordered = Num.increment(ordered)
		for (const edge of valid)
			if (edge.from === id) {
				const left = Num.decrement(indegree.get(edge.to) ?? 0)
				indegree.set(edge.to, left)
				if (left === 0) queue.push(edge.to)
			}
	}
	if (ordered < ids.size) {
		const looped = Arr.flatMap([...indegree.entries()], ([id, degree]) => (degree > 0 ? [id] : []))
		const first = looped[0]
		const message = `These nodes are in a loop or after one: ${Arr.join(looped, ", ")}. Flows run top to bottom and cannot loop.`
		issues.push(
			first === undefined ? { code: "cycle", message } : { code: "cycle", nodeId: first, message },
		)
	}

	// Reachability from entry nodes.
	const reached = new Set<string>()
	const stack = Arr.flatMap(graph.nodes, (node) => (isAlertFlowEntryKind(node.kind) ? [node.id] : []))
	for (let id = stack.pop(); id !== undefined; id = stack.pop()) {
		if (reached.has(id)) continue
		reached.add(id)
		for (const edge of valid) if (edge.from === id) stack.push(edge.to)
	}
	for (const node of graph.nodes)
		if (!reached.has(node.id))
			issues.push({
				code: "unreachable",
				nodeId: node.id,
				message: `"${node.id}" has no path from a signal or incident event, so it never runs.`,
			})

	for (const node of graph.nodes) {
		if (node.kind === "correlate") {
			const inputs = Arr.flatMap(valid, (edge) => {
				const input = edge.to === node.id ? ids.get(edge.from) : undefined
				return input === undefined ? [] : [input]
			})
			if (inputs.length < 2)
				issues.push({
					code: "correlate_needs_inputs",
					nodeId: node.id,
					message: `"${node.id}" combines signals and needs at least two signal nodes wired into it.`,
				})
			for (const input of inputs)
				if (input.kind !== "signal")
					issues.push({
						code: "correlate_input_not_signal",
						nodeId: node.id,
						message: `"${node.id}" can only combine signal nodes; "${input.id}" is a ${input.kind} node.`,
					})
		}
		if (node.kind === "branch") {
			const pathIds = Arr.map(node.paths, (path) => path.id)
			const dupe = Arr.findFirst(
				pathIds,
				(id, index) => pathIds.indexOf(id) !== index || id === "otherwise",
			)
			if (Option.isSome(dupe))
				issues.push({
					code: "duplicate_branch_path",
					nodeId: node.id,
					message: `"${node.id}" has two paths named "${dupe.value}" ("otherwise" is reserved).`,
				})
		}
		for (const condition of conditionsOf(node))
			if (Arr.contains(NUMERIC_OPS, condition.op) && typeof condition.value === "object")
				issues.push({
					code: "bad_condition_value",
					nodeId: node.id,
					message: `"${node.id}" compares ${condition.field} ${condition.op} against a list; give a number.`,
				})
			else if ((condition.op === "eq" || condition.op === "neq") && typeof condition.value === "object")
				issues.push({
					code: "bad_condition_value",
					nodeId: node.id,
					message: `"${node.id}" compares ${condition.field} ${condition.op} against a list; give one value, or use "in" for a list.`,
				})
		for (const field of Arr.map(conditionsOf(node), (condition) => condition.field)) {
			const match = FIELD_NODE_REF.exec(field)
			const kind = match?.[1]
			const ref = match?.[2]
			if (ref !== undefined && ids.get(ref)?.kind !== kind)
				issues.push({
					code: "unknown_field_node",
					nodeId: node.id,
					message: `"${node.id}" reads ${field}, but there is no ${kind} node named "${ref}".`,
				})
		}
		for (const port of alertFlowOutputPorts(node))
			if (
				!Arr.some(valid, (edge) => edge.from === node.id && edge.port === port) &&
				!quietlyUnwired(node, port)
			)
				warnings.push({
					code: "unwired_output",
					nodeId: node.id,
					port,
					message: `"${node.id}.${port}" leads nowhere; runs that take it stop there.`,
				})
	}

	// What a signal can reach, lifecycle paths left out: only these can open the run's incident.
	const fromSignals = new Set<string>()
	const signalStack = Arr.flatMap(graph.nodes, (node) => (node.kind === "signal" ? [node.id] : []))
	for (let id = signalStack.pop(); id !== undefined; id = signalStack.pop()) {
		if (fromSignals.has(id)) continue
		fromSignals.add(id)
		for (const edge of valid) if (edge.from === id) signalStack.push(edge.to)
	}
	if (!Arr.some(graph.nodes, (node) => isAlertFlowIncidentKind(node.kind) && fromSignals.has(node.id))) {
		warnings.push({
			code: "no_action",
			message: "No notify, page or status page node follows a signal: this flow never tells anyone.",
		})
		for (const node of graph.nodes)
			if (node.kind === "incident_event")
				issues.push({
					code: "incident_event_without_incident",
					nodeId: node.id,
					message: `"${node.id}" listens to the run's incident, but no path from a signal opens one (notify, page or status page).`,
				})
	}

	return { issues, warnings }
}

// ---- Run context and conditions ----------------------------------------------------------------

export interface FlowDiagnosisFacts {
	readonly status: "diagnosed" | "inconclusive" | "timeout"
	readonly confidence: "high" | "medium" | "low" | null
	readonly severity: string | null
	readonly classification: string | null
	readonly headline: string | null
	readonly suspectedCause: string | null
}

/** What branches and templates read. Stored on the run as JSON. */
export interface FlowRunContext {
	readonly trigger: {
		readonly signalNodeId: string
		readonly value: number | null
		readonly severity: string
		readonly groupKey: string
		readonly labels: Readonly<Record<string, string>>
	}
	readonly signals: Readonly<Record<string, { readonly value: number | null }>>
	readonly gather: Readonly<Record<string, { readonly count: number }>>
	readonly diagnosis: FlowDiagnosisFacts | null
}

const diagnosisField = (diagnosis: FlowDiagnosisFacts, field: string): string | null => {
	switch (field) {
		case "diagnosis.confidence":
			return diagnosis.confidence
		case "diagnosis.severity":
			return diagnosis.severity
		case "diagnosis.status":
			return diagnosis.status
		case "diagnosis.classification":
			return diagnosis.classification
		case "diagnosis.headline":
			return diagnosis.headline
		case "diagnosis.suspected_cause":
			return diagnosis.suspectedCause
		default:
			return null
	}
}

export const resolveField = (context: FlowRunContext, field: string): string | number | null => {
	if (field === "trigger.value") return context.trigger.value
	if (field === "trigger.severity") return context.trigger.severity
	if (field === "trigger.group_key") return context.trigger.groupKey
	if (Str.startsWith("group.")(field))
		return Option.getOrNull(Rec.get(context.trigger.labels, Str.slice(6)(field)))
	const ref = FIELD_NODE_REF.exec(field)
	if (ref?.[1] === "signal") return context.signals[ref[2] ?? ""]?.value ?? null
	if (ref?.[1] === "gather") return context.gather[ref[2] ?? ""]?.count ?? null
	return context.diagnosis === null ? null : diagnosisField(context.diagnosis, field)
}

const compareNumbers = (op: "gt" | "gte" | "lt" | "lte", a: number, b: number): boolean => {
	switch (op) {
		case "gt":
			return a > b
		case "gte":
			return a >= b
		case "lt":
			return a < b
		case "lte":
			return a <= b
	}
}

/** Missing values never match, except `neq` (a missing value is not equal to anything). */
export const evaluateCondition = (context: FlowRunContext, condition: AlertFlowCondition): boolean => {
	const actual = resolveField(context, condition.field)
	const expected = condition.value
	if (actual === null) return condition.op === "neq"
	switch (condition.op) {
		case "eq":
			return typeof expected === "number" ? Number(actual) === expected : String(actual) === expected
		case "neq":
			// A list compares as nothing here too; validation refuses it.
			if (typeof expected === "object") return false
			return typeof expected === "number" ? Number(actual) !== expected : String(actual) !== expected
		case "gt":
		case "gte":
		case "lt":
		case "lte": {
			// A list compares as nothing (Number([]) is 0); validation refuses it too.
			if (typeof expected === "object") return false
			const a = Number(actual)
			const b = Number(expected)
			return Number.isFinite(a) && Number.isFinite(b) && compareNumbers(condition.op, a, b)
		}
		case "in":
			return typeof expected === "object" && Arr.contains(expected, String(actual))
		case "contains":
			return (
				typeof expected === "string" &&
				Str.includes(Str.toLowerCase(expected))(Str.toLowerCase(String(actual)))
			)
	}
}

/** The port a branch takes. */
export const decideBranch = (node: AlertFlowNodeOf<"branch">, context: FlowRunContext): string =>
	Option.match(
		Arr.findFirst(node.paths, (path) =>
			Arr.every(path.when, (condition) => evaluateCondition(context, condition)),
		),
		{ onNone: () => "otherwise", onSome: (path) => path.id },
	)

// ---- Node decisions ----------------------------------------------------------------------------

export type NodeDecision =
	| { readonly kind: "take"; readonly port: string }
	| { readonly kind: "wait"; readonly untilMs: number }

/** The caller picks each input's breach: the run's own group when `match_groups_on` is set. */
export interface SignalState {
	readonly nodeId: string
	/** When the signal's current breach began for a matching group; null when it is not breaching. */
	readonly breachedSinceMs: number | null
}

const correlationMet = (
	mode: AlertFlowNodeOf<"correlate">["mode"],
	starts: ReadonlyArray<number | null>,
	windowMs: number,
): boolean => {
	if (mode === "any") return Arr.some(starts, (start) => start !== null)
	const values = Arr.flatMap(starts, (start) => (start === null ? [] : [start]))
	if (values.length !== starts.length || !Arr.isReadonlyArrayNonEmpty(values)) return false
	if (Num.subtract(Num.ReducerMax.combineAll(values), Num.ReducerMin.combineAll(values)) > windowMs)
		return false
	return (
		mode === "all" ||
		Arr.every(values, (start, index) => index === 0 || start >= (values[Num.decrement(index)] ?? 0))
	)
}

/**
 * Correlate: `all` passes once every input breaches with starts within the window of each other,
 * `sequence` also needs the starts in input order, `any` passes at once. Waits until the window
 * after the run started, then takes `not_met`.
 */
export const decideCorrelate = (
	node: AlertFlowNodeOf<"correlate">,
	inputs: ReadonlyArray<SignalState>,
	runStartedAtMs: number,
	nowMs: number,
): NodeDecision => {
	const windowMs = Num.multiply(node.within_minutes, 60_000)
	const deadline = Num.sum(runStartedAtMs, windowMs)
	// A breach that began after the deadline does not count, however late this decision runs.
	const starts = Arr.map(inputs, (input) =>
		input.breachedSinceMs !== null && input.breachedSinceMs <= deadline ? input.breachedSinceMs : null,
	)
	if (correlationMet(node.mode, starts, windowMs)) return { kind: "take", port: "met" }
	return nowMs >= deadline ? { kind: "take", port: "not_met" } : { kind: "wait", untilMs: deadline }
}

/** Gate facts the engine reads; the schedule condition is decided here from the clock. */
export interface GateFacts {
	readonly deployInWindow: (serviceName: string | null, withinMinutes: number) => boolean
	readonly maintenanceOpen: boolean
	readonly silenced: boolean
}

/** Day of week (0 = Sunday) and hour in a time zone; the schema only admits zones that resolve. */
export const zonedDayHour = (
	nowMs: number,
	timeZone: string,
): { readonly day: number; readonly hour: number } =>
	Option.match(
		Option.flatMap(DateTime.zoneMakeNamed(timeZone), (zone) =>
			DateTime.makeZoned(nowMs, { timeZone: zone }),
		),
		{
			onNone: () => {
				const utc = DateTime.toPartsUtc(DateTime.makeUnsafe(nowMs))
				return { day: utc.weekDay, hour: utc.hour }
			},
			onSome: (zoned) => {
				const parts = DateTime.toParts(zoned)
				return { day: parts.weekDay, hour: parts.hour }
			},
		},
	)

/** Inside a weekly window; one that ends at or before its start runs past midnight into the next day. */
export const insideWeeklyWindow = (
	days: ReadonlyArray<number>,
	startHour: number,
	endHour: number,
	at: { readonly day: number; readonly hour: number },
): boolean =>
	startHour < endHour
		? Arr.contains(days, at.day) && at.hour >= startHour && at.hour < endHour
		: (Arr.contains(days, at.day) && at.hour >= startHour) ||
			(Arr.contains(days, Num.remainder(Num.sum(at.day, 6), 7)) && at.hour < endHour)

type GateCondition = AlertFlowNodeOf<"gate">["conditions"][number]

const gateHolds = (
	condition: GateCondition,
	facts: GateFacts,
	context: FlowRunContext,
	nowMs: number,
): boolean => {
	switch (condition.type) {
		case "deploy":
			return facts.deployInWindow(condition.service_name, condition.within_minutes)
		case "maintenance":
			return facts.maintenanceOpen
		case "silence":
			return facts.silenced
		case "schedule": {
			const inside = insideWeeklyWindow(
				condition.days,
				condition.start_hour,
				condition.end_hour,
				zonedDayHour(nowMs, condition.time_zone),
			)
			return inside === condition.suppress_inside
		}
		case "condition":
			return evaluateCondition(context, condition.condition)
	}
}

/** The first gate condition that holds, or null to pass. */
export const firstHoldingGate = (
	node: AlertFlowNodeOf<"gate">,
	facts: GateFacts,
	context: FlowRunContext,
	nowMs: number,
): GateCondition | null =>
	Option.getOrNull(
		Arr.findFirst(node.conditions, (condition) => gateHolds(condition, facts, context, nowMs)),
	)

/** Wait: the first visit sleeps; the wake-up rechecks (when asked) that the trigger still breaches. */
export const decideWait = (
	node: AlertFlowNodeOf<"wait">,
	enteredAtMs: number,
	nowMs: number,
	stillBreaching: boolean,
): NodeDecision => {
	const untilMs = Num.sum(enteredAtMs, Num.multiply(node.minutes, 60_000))
	if (nowMs < untilMs) return { kind: "wait", untilMs }
	if (!node.recheck) return { kind: "take", port: "out" }
	return { kind: "take", port: stillBreaching ? "holds" : "recovered" }
}

/**
 * Investigate: `diagnosis` when one landed by the node's limit (`landedAtMs`, its diagnosis time),
 * `timeout` once the limit passed without one, however late this decision runs.
 */
export const decideInvestigate = (
	node: AlertFlowNodeOf<"investigate">,
	enteredAtMs: number,
	nowMs: number,
	landedAtMs: number | null,
): NodeDecision => {
	const untilMs = Num.sum(enteredAtMs, Num.multiply(node.timeout_minutes, 60_000))
	if (landedAtMs !== null && landedAtMs <= untilMs) return { kind: "take", port: "diagnosis" }
	return nowMs >= untilMs ? { kind: "take", port: "timeout" } : { kind: "wait", untilMs }
}

// ---- Tokens ------------------------------------------------------------------------------------

export interface FlowToken {
	readonly nodeId: string
	/** When the token reached the node. */
	readonly enteredAtMs: number
	/** When the engine should look at it next. */
	readonly wakeAtMs: number
}

export interface FlowTokenState {
	readonly tokens: ReadonlyArray<FlowToken>
	/** Nodes that finished. A node runs at most once per run, so a second edge into it is a merge. */
	readonly visited: ReadonlyArray<string>
}

/** The node finished on `port`: drop its token and hand one to each successor not yet run or queued. */
export const takePort = (
	graph: AlertFlowGraph,
	state: FlowTokenState,
	nodeId: string,
	port: string,
	nowMs: number,
): FlowTokenState => {
	const visited = Arr.contains(state.visited, nodeId) ? state.visited : Arr.append(state.visited, nodeId)
	const remaining = Arr.filter(state.tokens, (token) => token.nodeId !== nodeId)
	const queued = new Set([...visited, ...Arr.map(remaining, (token) => token.nodeId)])
	const next = Arr.flatMap(successors(graph, nodeId, port), (id): ReadonlyArray<FlowToken> =>
		queued.has(id) ? [] : [{ nodeId: id, enteredAtMs: nowMs, wakeAtMs: nowMs }],
	)
	return { tokens: Arr.appendAll(remaining, next), visited }
}

/** The node is waiting: keep its token, sleeping until `untilMs`. */
export const sleepToken = (state: FlowTokenState, nodeId: string, untilMs: number): FlowTokenState => ({
	...state,
	tokens: Arr.map(state.tokens, (token) =>
		token.nodeId === nodeId ? { ...token, wakeAtMs: untilMs } : token,
	),
})

/** A run's first state: a token on the signal node that fired. */
export const startTokens = (signalNodeId: AlertFlowNodeId, nowMs: number): FlowTokenState => ({
	tokens: [{ nodeId: signalNodeId, enteredAtMs: nowMs, wakeAtMs: nowMs }],
	visited: [],
})

/** Starts a lifecycle path (an incident_event node) on a run. */
export const startLifecycleToken = (state: FlowTokenState, nodeId: string, nowMs: number): FlowTokenState =>
	Arr.contains(state.visited, nodeId) || Arr.some(state.tokens, (token) => token.nodeId === nodeId)
		? state
		: { ...state, tokens: Arr.append(state.tokens, { nodeId, enteredAtMs: nowMs, wakeAtMs: nowMs }) }

export const dueTokens = (state: FlowTokenState, nowMs: number): ReadonlyArray<FlowToken> =>
	Arr.filter(state.tokens, (token) => token.wakeAtMs <= nowMs)

export const nextWakeAt = (state: FlowTokenState): number | null =>
	Arr.isReadonlyArrayNonEmpty(state.tokens)
		? Num.ReducerMin.combineAll(Arr.map(state.tokens, (token) => token.wakeAtMs))
		: null

/** Signal nodes in the flow for a rule. */
export const signalNodesForRule = (
	graph: AlertFlowGraph,
	ruleId: string,
): ReadonlyArray<AlertFlowNodeOf<"signal">> =>
	Arr.flatMap(graph.nodes, (node) => (node.kind === "signal" && node.rule_id === ruleId ? [node] : []))

/** Rules a flow reads: each is routed (opens no incident of its own) while the flow is enabled. */
export const flowRuleIds = (graph: AlertFlowGraph): ReadonlyArray<AlertRuleId> =>
	Arr.dedupe(Arr.flatMap(graph.nodes, (node) => (node.kind === "signal" ? [node.rule_id] : [])))

// ---- Summary -----------------------------------------------------------------------------------

export interface FlowNames {
	readonly rule?: (id: string) => string | undefined
	readonly destination?: (id: string) => string | undefined
	readonly chain?: (id: string) => string | undefined
}

const CONDITION_OPS = {
	eq: "is",
	neq: "is not",
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
	in: "is one of",
	contains: "contains",
} as const satisfies Record<AlertFlowCondition["op"], string>

const describeCondition = (condition: AlertFlowCondition): string => {
	const value =
		typeof condition.value === "object" ? Arr.join(condition.value, ", ") : String(condition.value)
	return `${condition.field} ${CONDITION_OPS[condition.op]} ${value}`
}

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const describeGate = (condition: GateCondition): string => {
	switch (condition.type) {
		case "deploy":
			return `${condition.service_name ?? "any service"} deployed in the last ${condition.within_minutes}m`
		case "maintenance":
			return "a maintenance window is open"
		case "silence":
			return "it is silenced"
		case "schedule": {
			const days = Arr.join(
				Arr.map(condition.days, (day) => WEEKDAY_NAMES[day] ?? String(day)),
				", ",
			)
			return condition.suppress_inside
				? `between ${condition.start_hour}:00 and ${condition.end_hour}:00 ${condition.time_zone} on ${days}`
				: `outside ${condition.start_hour}:00-${condition.end_hour}:00 ${condition.time_zone} on ${days}`
		}
		case "condition":
			return describeCondition(condition.condition)
	}
}

const describeIncidentEvent = (event: AlertFlowNodeOf<"incident_event">["event"]): string => {
	switch (event.type) {
		case "unacknowledged":
			return `when the incident is unacknowledged for ${event.after_minutes}m`
		case "resolved":
			return "when the incident resolves"
		case "repeated":
			return `when this flow opens ${event.count} incidents within ${event.within_minutes}m`
	}
}

const describeCorrelate = (node: AlertFlowNodeOf<"correlate">): string => {
	if (node.mode === "any") return "any of its signals breaches"
	const matched = Arr.isReadonlyArrayNonEmpty(node.match_groups_on)
		? `, matched on ${Arr.join(node.match_groups_on, ", ")}`
		: ""
	return `${node.mode === "all" ? "all" : "in order,"} its signals breach within ${node.within_minutes}m${matched}`
}

/** One short clause for a node, as the canvas header and the summary show it. */
export const describeNode = (node: AlertFlowNode, names: FlowNames = {}): string => {
	switch (node.kind) {
		case "signal":
			return `${names.rule?.(node.rule_id) ?? `rule ${node.rule_id}`} breaches`
		case "correlate":
			return describeCorrelate(node)
		case "gate":
			return `unless ${Arr.join(Arr.map(node.conditions, describeGate), ", or ")}`
		case "wait":
			return node.recheck ? `wait ${node.minutes}m and recheck` : `wait ${node.minutes}m`
		case "gather":
			return `gather ${Arr.join(
				Arr.map(node.items, (item) => `${Str.replaceAll("_", " ")(item.type)} (${item.limit})`),
				", ",
			)}`
		case "investigate":
			return `investigate, up to ${node.timeout_minutes}m${
				node.classify === undefined ? "" : `, asking "${node.classify.question}"`
			}`
		case "branch":
			return `branch on ${Arr.join(
				Arr.map(node.paths, (path) =>
					Arr.isReadonlyArrayNonEmpty(path.when)
						? Arr.join(Arr.map(path.when, describeCondition), " and ")
						: path.id,
				),
				" / ",
			)}`
		case "notify":
			return `notify ${Arr.join(
				Arr.map(node.destination_ids, (id) => names.destination?.(id) ?? id),
				", ",
			)} at ${node.severity}`
		case "page":
			return `page ${names.chain?.(node.escalation_chain_id) ?? `chain ${node.escalation_chain_id}`} at ${node.severity}`
		case "status_page":
			return `set the status page component to ${node.status}`
		case "incident_event":
			return describeIncidentEvent(node.event)
		case "end":
			return `stop (${node.outcome})`
	}
}

/**
 * The flow as indented lines, depth first from each entry node, ports named where a node has
 * more than one. This is what an agent reads back and what the rules list shows.
 */
export const summarizeFlow = (graph: AlertFlowGraph, names: FlowNames = {}): string => {
	const lines: Array<string> = []
	const printed = new Set<string>()
	const walk = (id: string, depth: number, via: string | null): void => {
		const node = nodeById(graph, id)
		if (node === undefined) return
		const pad = Str.repeat(depth)("  ")
		const prefix = via === null ? "" : `[${via}] `
		if (printed.has(id)) {
			lines.push(`${pad}${prefix}-> ${id} (above)`)
			return
		}
		printed.add(id)
		lines.push(`${pad}${prefix}${id}: ${describeNode(node, names)}`)
		const ports = alertFlowOutputPorts(node)
		for (const port of ports)
			for (const next of successors(graph, id, port))
				walk(next, Num.increment(depth), ports.length > 1 ? port : null)
	}
	for (const node of graph.nodes)
		if (isAlertFlowEntryKind(node.kind) && !printed.has(node.id)) walk(node.id, 0, null)
	return Arr.join(lines, "\n")
}
