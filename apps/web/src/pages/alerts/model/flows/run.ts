import { floor } from "@maple/math"
import type { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Option } from "effect"
import { FLOW_NOT_FOUND_CODE } from "./data"
import { isoMs, portLabel } from "./kinds"

// How a flow run reads: its status and step outcomes as words and tones, each step's duration and
// where it sits on the run's timeline. The list, the run page and the editor's overlay share them.

type RunStatus = V2AlertFlowRun["status"]
type Step = V2AlertFlowRun["steps"][number]

export const RUN_STATUS_LABEL = {
	running: "Running",
	incident_open: "Incident open",
	completed: "Completed",
	suppressed: "Suppressed",
	cancelled: "Cancelled",
	failed: "Failed",
} as const satisfies Record<RunStatus, string>

/** A run's status as a dot beside its label (the list's Last run column). */
export const RUN_STATUS_DOT = {
	running: "live",
	incident_open: "crit",
	completed: "ok",
	suppressed: "neutral",
	cancelled: "neutral",
	failed: "crit",
} as const satisfies Record<RunStatus, "live" | "crit" | "ok" | "neutral">

/** A run's status as a badge (the run page's title). */
export const RUN_STATUS_BADGE = {
	running: "live",
	incident_open: "crit",
	completed: "ok",
	suppressed: "muted",
	cancelled: "muted",
	failed: "crit",
} as const satisfies Record<RunStatus, "live" | "crit" | "ok" | "muted">

export const OUTCOME_LABEL = {
	passed: "passed",
	waiting: "waiting",
	suppressed: "suppressed",
	sent: "sent",
	would_send: "would send",
	failed: "failed",
} as const satisfies Record<Step["outcome"], string>

export const OUTCOME_TONE = {
	passed: "ok",
	waiting: "warn",
	suppressed: "muted",
	sent: "ok",
	would_send: "warn",
	failed: "crit",
} as const satisfies Record<Step["outcome"], "ok" | "warn" | "crit" | "muted">

/** `3m 2s`, `21s`, `<1s` between two ISO times; running steps read "running". */
export const stepDuration = (startedAt: string, endedAt: string | null): string => {
	if (endedAt === null) return "running"
	const seconds = Num.ReducerMax.combine(
		0,
		Num.round(Num.divideUnsafe(Num.subtract(isoMs(endedAt), isoMs(startedAt)), 1000), 0),
	)
	if (seconds < 1) return "<1s"
	if (seconds < 60) return `${seconds}s`
	const minutes = floor(Num.divideUnsafe(seconds, 60))
	const rest = Num.remainder(seconds, 60)
	return rest === 0 ? `${minutes}m` : `${minutes}m ${rest}s`
}

/** Where a step sits in the run, as left offset and width percentages of the whole run. */
export const stepBar = (
	run: Pick<V2AlertFlowRun, "started_at" | "ended_at" | "steps">,
	step: Step,
): { readonly left: number; readonly width: number } => {
	const start = isoMs(run.started_at)
	const ends = Arr.map(run.steps, (s) => isoMs(s.ended_at ?? s.started_at))
	const end = Num.ReducerMax.combineAll([
		isoMs(run.ended_at ?? run.started_at),
		...ends,
		Num.increment(start),
	])
	const total = Num.subtract(end, start)
	const from = Num.subtract(isoMs(step.started_at), start)
	const to = Num.subtract(isoMs(step.ended_at ?? run.ended_at ?? step.started_at), start)
	const left = Num.ReducerMin.combine(
		99,
		Num.ReducerMax.combine(0, Num.multiply(Num.divideUnsafe(from, total), 100)),
	)
	return {
		left,
		width: Num.ReducerMax.combine(
			1,
			Num.ReducerMin.combine(
				Num.subtract(100, left),
				Num.multiply(Num.divideUnsafe(Num.subtract(to, from), total), 100),
			),
		),
	}
}

/** What a step's Took column says: still waiting, no output taken, or the output it left by. */
export const stepTook = (step: Step): string =>
	step.ended_at === null ? "waiting" : step.port === null ? "no output" : portLabel(step.port)

/** The node a step ran, when the flow was read and still has it. */
export const nodeOfStep = (flow: V2AlertFlow | null, nodeId: string) =>
	Option.flatMap(Option.fromNullishOr(flow), (f) =>
		Arr.findFirst(f.graph.nodes, (node) => node.id === nodeId),
	)

/**
 * The run's flow as the page reads it: read, deleted (its run still reads, with generic step
 * labels), failed (a retry reads it again), or still loading.
 */
export type RunFlowState =
	| Readonly<{ _tag: "Read"; flow: V2AlertFlow }>
	| Readonly<{ _tag: "Deleted" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure }>
	| Readonly<{ _tag: "Loading" }>

export const runFlowState = (flow: V2AlertFlow | null, failure: LoadFailure | null): RunFlowState =>
	flow !== null
		? { _tag: "Read", flow }
		: failure === null
			? { _tag: "Loading" }
			: failure.code === FLOW_NOT_FOUND_CODE
				? { _tag: "Deleted" }
				: { _tag: "Failed", failure }

/** 404 on a run read: deleted with its flow, or another org's. */
export const RUN_NOT_FOUND_CODE = "alert_flow_run_not_found"
