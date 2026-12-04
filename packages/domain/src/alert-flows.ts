// Alert flows: a graph of nodes that decides what happens after alert rules breach.
// One document shape for people (the canvas), agents (MCP), the v2 API and storage, so it is
// snake_case throughout. Design: docs/multi-step-alerts-plan.md.

import {
	AlertDestinationId,
	AlertRuleId,
	EscalationChainId,
	StatusPageComponentId,
	StatusPageId,
} from "@maple/primitives"
import { Array as Arr, Schema } from "effect"
import { MaintenanceTimeZone } from "./alert-maintenance-windows"
import { AlertSeverity } from "./alerts"

export const MAX_FLOW_NODES = 40
export const MAX_FLOW_EDGES = 80
export const MAX_FLOW_WAIT_MINUTES = 1440
export const MAX_FLOW_BRANCH_PATHS = 6
export const MAX_FLOW_CONDITIONS = 8
export const MAX_FLOW_CLASSIFY_CHOICES = 8
export const MAX_FLOW_GATHER_ITEMS = 6

/** Agent-friendly node ids: `gate`, `page_checkout`. Edges name ports as `<node_id>.<port>`. */
export const AlertFlowNodeId = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}$/u)).annotate({
	identifier: "@maple/AlertFlowNodeId",
	title: "Alert Flow Node ID",
	description: "Lowercase letters, digits and underscores, starting with a letter, at most 40 characters.",
})
export type AlertFlowNodeId = typeof AlertFlowNodeId.Type

/** Branch path ids and classification choices share the node-id grammar. */
export const AlertFlowLabel = AlertFlowNodeId

const Minutes = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_FLOW_WAIT_MINUTES }))
const ShortText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
const IntBetween = (minimum: number, maximum: number) =>
	Schema.Int.check(Schema.isBetween({ minimum, maximum }))

/** Bounded, non-empty arrays: plain arrays on the wire (generated clients skip tuple `prefixItems`). */
const NonEmpty = <S extends Schema.Top>(item: S, max: number) =>
	Schema.Array(item)
		.pipe(Schema.refine(Arr.isReadonlyArrayNonEmpty, { message: "needs at least one item" }))
		.check(Schema.isMinLength(1), Schema.isMaxLength(max))

export const AlertFlowPosition = Schema.Struct({ x: Schema.Finite, y: Schema.Finite }).annotate({
	identifier: "@maple/AlertFlowPosition",
})
export type AlertFlowPosition = typeof AlertFlowPosition.Type

// ---- Conditions (Branch, Gate) -----------------------------------------------------------------

/**
 * A value a branch reads from the run's context:
 * - `trigger.value`, `trigger.severity`, `trigger.group_key`
 * - `signal.<node_id>.value` for any signal node
 * - `group.<label>` for a group-by label of the triggering signal (`group.http.route`)
 * - `diagnosis.confidence` (`high|medium|low`), `diagnosis.severity`, `diagnosis.status`
 *   (`diagnosed|inconclusive|timeout`), `diagnosis.classification`, `diagnosis.headline`,
 *   `diagnosis.suspected_cause`
 * - `gather.<node_id>.count`
 */
export const AlertFlowFieldRef = Schema.String.check(
	Schema.isPattern(
		/^(trigger\.(value|severity|group_key)|signal\.[a-z][a-z0-9_]{0,39}\.value|group\.[A-Za-z0-9_.-]{1,120}|diagnosis\.(confidence|severity|status|classification|headline|suspected_cause)|gather\.[a-z][a-z0-9_]{0,39}\.count)$/u,
	),
).annotate({
	identifier: "@maple/AlertFlowFieldRef",
	title: "Alert Flow Field Reference",
	description:
		"trigger.value | trigger.severity | trigger.group_key | signal.<node_id>.value | group.<label> | diagnosis.confidence | diagnosis.severity | diagnosis.status | diagnosis.classification | diagnosis.headline | diagnosis.suspected_cause | gather.<node_id>.count",
})
export type AlertFlowFieldRef = typeof AlertFlowFieldRef.Type

export const AlertFlowConditionOp = Schema.Literals([
	"eq",
	"neq",
	"gt",
	"gte",
	"lt",
	"lte",
	"in",
	"contains",
]).annotate({
	identifier: "@maple/AlertFlowConditionOp",
})
export type AlertFlowConditionOp = typeof AlertFlowConditionOp.Type

export const AlertFlowConditionValue = Schema.Union([
	Schema.String,
	Schema.Finite,
	Schema.Array(Schema.String).check(Schema.isMaxLength(20)),
])
export type AlertFlowConditionValue = typeof AlertFlowConditionValue.Type

export const AlertFlowCondition = Schema.Struct({
	field: AlertFlowFieldRef,
	op: AlertFlowConditionOp,
	value: AlertFlowConditionValue,
}).annotate({ identifier: "@maple/AlertFlowCondition", title: "Alert Flow Condition" })
export type AlertFlowCondition = typeof AlertFlowCondition.Type

/** All conditions must hold. A path with none always matches. */
export const AlertFlowBranchPath = Schema.Struct({
	id: AlertFlowLabel,
	label: Schema.optionalKey(ShortText),
	when: Schema.Array(AlertFlowCondition).check(Schema.isMaxLength(MAX_FLOW_CONDITIONS)),
}).annotate({ identifier: "@maple/AlertFlowBranchPath" })
export type AlertFlowBranchPath = typeof AlertFlowBranchPath.Type

export const AlertFlowGateCondition = Schema.Union([
	/** A deploy (a new `service.version`) of the service, or of any service when null, in the window. */
	Schema.Struct({
		type: Schema.Literal("deploy"),
		service_name: Schema.NullOr(ShortText),
		within_minutes: Minutes,
	}),
	/** A maintenance window covering the triggering signal's rule is open. */
	Schema.Struct({ type: Schema.Literal("maintenance") }),
	/** A silence matches the triggering signal's rule and group. */
	Schema.Struct({ type: Schema.Literal("silence") }),
	/** Inside (or outside) a weekly window in a time zone. */
	Schema.Struct({
		type: Schema.Literal("schedule"),
		/** An IANA zone; an unknown one fails to decode rather than reading as UTC. */
		time_zone: MaintenanceTimeZone,
		/** 0 is Sunday. An `end_hour` at or before `start_hour` runs past midnight (22 to 6). */
		days: Schema.Array(IntBetween(0, 6)).check(Schema.isMinLength(1), Schema.isMaxLength(7)),
		start_hour: IntBetween(0, 23),
		end_hour: IntBetween(1, 24),
		/** true: suppress inside the window; false: suppress outside it (business hours only). */
		suppress_inside: Schema.Boolean,
	}),
	Schema.Struct({ type: Schema.Literal("condition"), condition: AlertFlowCondition }),
]).annotate({ identifier: "@maple/AlertFlowGateCondition", title: "Alert Flow Gate Condition" })
export type AlertFlowGateCondition = typeof AlertFlowGateCondition.Type

export const AlertFlowGatherItem = Schema.Union([
	Schema.Struct({ type: Schema.Literal("top_failing_routes"), limit: IntBetween(1, 20) }),
	Schema.Struct({ type: Schema.Literal("recent_deploys"), limit: IntBetween(1, 10) }),
	Schema.Struct({ type: Schema.Literal("error_traces"), limit: IntBetween(1, 20) }),
	Schema.Struct({
		type: Schema.Literal("recent_logs"),
		limit: IntBetween(1, 50),
		min_severity: Schema.Literals(["warn", "error"]),
	}),
]).annotate({ identifier: "@maple/AlertFlowGatherItem", title: "Alert Flow Gather Item" })
export type AlertFlowGatherItem = typeof AlertFlowGatherItem.Type

export const AlertFlowIncidentEvent = Schema.Union([
	Schema.Struct({ type: Schema.Literal("unacknowledged"), after_minutes: Minutes }),
	Schema.Struct({ type: Schema.Literal("resolved") }),
	/** This flow opened `count` incidents (this one included) within the window. */
	Schema.Struct({ type: Schema.Literal("repeated"), count: IntBetween(2, 50), within_minutes: Minutes }),
]).annotate({ identifier: "@maple/AlertFlowIncidentEvent" })
export type AlertFlowIncidentEvent = typeof AlertFlowIncidentEvent.Type

// ---- Nodes, built over the id codecs so the v2 API can decode public ids in place -------------

export interface AlertFlowRefCodecs {
	readonly rule: Schema.Codec<AlertRuleId, string>
	readonly destination: Schema.Codec<AlertDestinationId, string>
	readonly chain: Schema.Codec<EscalationChainId, string>
	readonly statusPage: Schema.Codec<StatusPageId, string>
	readonly component: Schema.Codec<StatusPageComponentId, string>
}

export const makeAlertFlowSchemas = <R extends AlertFlowRefCodecs>(refs: R) => {
	const base = {
		id: AlertFlowNodeId,
		title: Schema.optionalKey(ShortText),
		/** Canvas position; absent means the canvas lays the node out. */
		position: Schema.optionalKey(AlertFlowPosition),
	}
	const node = Schema.Union([
		/** Starts a run when the rule breaches (after its own N-of-M and hysteresis). */
		Schema.Struct({ ...base, kind: Schema.Literal("signal"), rule_id: refs.rule }),
		/**
		 * Joins signal nodes: `all` needs every input breaching within the window, `sequence` in
		 * edge order, `any` passes on the first. Groups must match on `match_groups_on` when set.
		 */
		Schema.Struct({
			...base,
			kind: Schema.Literal("correlate"),
			mode: Schema.Literals(["all", "any", "sequence"]),
			within_minutes: Minutes,
			/**
			 * Non-empty: an input counts only when it breaches on the run's own group key (the rules
			 * group by these labels). Empty: a breach on any of the input's groups counts.
			 */
			match_groups_on: Schema.Array(ShortText).check(Schema.isMaxLength(5)),
		}),
		/** Takes `suppressed` when any condition holds. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("gate"),
			conditions: NonEmpty(AlertFlowGateCondition, MAX_FLOW_CONDITIONS),
		}),
		/** Waits, then (with `recheck`) takes `holds` or `recovered`. */
		Schema.Struct({ ...base, kind: Schema.Literal("wait"), minutes: Minutes, recheck: Schema.Boolean }),
		/** Read-only queries whose results the notifications and the investigation get. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("gather"),
			items: NonEmpty(AlertFlowGatherItem, MAX_FLOW_GATHER_ITEMS),
		}),
		/** One investigation (one agent turn ending in `submit_diagnosis`), waited on up to the timeout. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("investigate"),
			timeout_minutes: IntBetween(1, 30),
			instructions: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
			/** A question the diagnosis answers with one choice, read as `diagnosis.classification`. */
			classify: Schema.optionalKey(
				Schema.Struct({
					question: ShortText,
					choices: NonEmpty(AlertFlowLabel, MAX_FLOW_CLASSIFY_CHOICES),
				}),
			),
		}),
		/** Takes the first path whose conditions hold, else `otherwise`. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("branch"),
			paths: NonEmpty(AlertFlowBranchPath, MAX_FLOW_BRANCH_PATHS),
		}),
		/** Sends to destinations (chat, email, webhook, PagerDuty, Linear...). Opens the run's incident. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("notify"),
			destination_ids: NonEmpty(refs.destination, 10),
			severity: AlertSeverity,
		}),
		/** Starts an escalation chain on the run's incident, opening it if needed. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("page"),
			escalation_chain_id: refs.chain,
			severity: AlertSeverity,
		}),
		/** Sets a status page component while the run's incident is open; resets it on resolve. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("status_page"),
			status_page_id: refs.statusPage,
			component_id: refs.component,
			status: Schema.Literals(["degraded", "down"]),
		}),
		/** Starts a path when the run's incident goes unacknowledged, resolves, or repeats. */
		Schema.Struct({ ...base, kind: Schema.Literal("incident_event"), event: AlertFlowIncidentEvent }),
		/** A named stop, shown as the run's outcome. */
		Schema.Struct({
			...base,
			kind: Schema.Literal("end"),
			outcome: Schema.Literals(["suppressed", "recovered", "done"]),
		}),
	]).annotate({ identifier: "@maple/AlertFlowNode", title: "Alert Flow Node" })

	const graph = Schema.Struct({
		nodes: Schema.Array(node).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_FLOW_NODES)),
		edges: Schema.Array(AlertFlowEdge).check(Schema.isMaxLength(MAX_FLOW_EDGES)),
	}).annotate({ identifier: "@maple/AlertFlowGraph", title: "Alert Flow Graph" })
	return { node, graph }
}

/** `from` is `<node_id>.<port>`; a bare node id means its only port (`out`). */
export const AlertFlowEdge = Schema.Struct({
	from: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]{0,39}(\.[a-z][a-z0-9_]{0,39})?$/u)),
	to: AlertFlowNodeId,
}).annotate({ identifier: "@maple/AlertFlowEdge", title: "Alert Flow Edge" })
export type AlertFlowEdge = typeof AlertFlowEdge.Type

const internal = makeAlertFlowSchemas({
	rule: AlertRuleId,
	destination: AlertDestinationId,
	chain: EscalationChainId,
	statusPage: StatusPageId,
	component: StatusPageComponentId,
})

export const AlertFlowNode = internal.node
export type AlertFlowNode = typeof AlertFlowNode.Type
export type AlertFlowNodeKind = AlertFlowNode["kind"]
export type AlertFlowNodeOf<K extends AlertFlowNodeKind> = Extract<AlertFlowNode, { readonly kind: K }>

export const AlertFlowGraph = internal.graph
export type AlertFlowGraph = typeof AlertFlowGraph.Type

export const ALERT_FLOW_NODE_KINDS = [
	"signal",
	"correlate",
	"gate",
	"wait",
	"gather",
	"investigate",
	"branch",
	"notify",
	"page",
	"status_page",
	"incident_event",
	"end",
] as const satisfies ReadonlyArray<AlertFlowNodeKind>

/** Kinds that start paths: they take no input edge. */
export const isAlertFlowEntryKind = (kind: AlertFlowNodeKind): kind is "signal" | "incident_event" =>
	kind === "signal" || kind === "incident_event"

/** Kinds that open the run's incident when reached. */
export const isAlertFlowIncidentKind = (kind: AlertFlowNodeKind): kind is "notify" | "page" | "status_page" =>
	kind === "notify" || kind === "page" || kind === "status_page"

/** The output ports a node exposes, in display order. */
export const alertFlowOutputPorts = (node: AlertFlowNode): ReadonlyArray<string> => {
	switch (node.kind) {
		case "signal":
		case "gather":
		case "notify":
		case "page":
		case "status_page":
		case "incident_event":
			return ["out"]
		case "correlate":
			return ["met", "not_met"]
		case "gate":
			return ["pass", "suppressed"]
		case "wait":
			return node.recheck ? ["holds", "recovered"] : ["out"]
		case "investigate":
			return ["diagnosis", "timeout"]
		case "branch":
			return Arr.append(
				Arr.map(node.paths, (path) => path.id),
				"otherwise",
			)
		case "end":
			return []
	}
}

export const AlertFlowMode = Schema.Literals(["live", "shadow"]).annotate({
	identifier: "@maple/AlertFlowMode",
	title: "Alert Flow Mode",
	description: "shadow runs every node but records what it would have sent instead of sending.",
})
export type AlertFlowMode = typeof AlertFlowMode.Type

/** The mode a new flow starts in: it records what it would send until switched live. */
export const ALERT_FLOW_SHADOW_MODE: AlertFlowMode = "shadow"

// ---- Runs --------------------------------------------------------------------------------------

export const AlertFlowRunStatus = Schema.Literals([
	/** Tokens are moving or waiting. */
	"running",
	/** Every path stopped and the run's incident is still open (lifecycle nodes may still fire). */
	"incident_open",
	/** Ended with at least one action taken. */
	"completed",
	/** Ended before any action: a gate, a recovery, an unmet correlation, an end node. */
	"suppressed",
	/** The flow was edited, disabled or deleted, or a person cancelled the run. */
	"cancelled",
	"failed",
]).annotate({ identifier: "@maple/AlertFlowRunStatus", title: "Alert Flow Run Status" })
export type AlertFlowRunStatus = typeof AlertFlowRunStatus.Type

export const ACTIVE_ALERT_FLOW_RUN_STATUSES = [
	"running",
	"incident_open",
] as const satisfies ReadonlyArray<AlertFlowRunStatus>

export const AlertFlowStepOutcome = Schema.Literals([
	"passed",
	"waiting",
	"suppressed",
	"sent",
	"would_send",
	"failed",
]).annotate({ identifier: "@maple/AlertFlowStepOutcome", title: "Alert Flow Step Outcome" })
export type AlertFlowStepOutcome = typeof AlertFlowStepOutcome.Type
