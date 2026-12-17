import * as Num from "effect/Number"
import type { WorkflowState } from "@maple/domain/http"
import { TONE_COLOR } from "@maple/ui/lib/tone"

// An error issue's workflow state: its label and the ring icon that fills as work progresses.

export const WORKFLOW_LABEL = {
	triage: "Triage",
	regressed: "Regressed",
	todo: "Todo",
	in_progress: "In progress",
	in_review: "In review",
	verifying: "Verifying",
	done: "Done",
	cancelled: "Cancelled",
	wontfix: "Won't fix",
} satisfies Record<WorkflowState, string>

const WORKFLOW_COLOR = {
	triage: "var(--workflow-triage)",
	regressed: TONE_COLOR.crit,
	todo: "var(--workflow-todo)",
	in_progress: "var(--workflow-in-progress)",
	in_review: "var(--workflow-in-review)",
	verifying: "var(--workflow-verifying)",
	done: TONE_COLOR.done,
	cancelled: "var(--workflow-cancelled)",
	wontfix: "var(--workflow-wontfix)",
} satisfies Record<WorkflowState, string>

const polarToCartesian = (cx: number, cy: number, r: number, angleDeg: number) => {
	const rad = Num.divideUnsafe(Num.multiply(Num.subtract(angleDeg, 90), Math.PI), 180)
	return { x: Num.sum(cx, Num.multiply(r, Math.cos(rad))), y: Num.sum(cy, Num.multiply(r, Math.sin(rad))) }
}

const describeArc = (cx: number, cy: number, r: number, startAngle: number, endAngle: number): string => {
	const start = polarToCartesian(cx, cy, r, endAngle)
	const end = polarToCartesian(cx, cy, r, startAngle)
	const largeArc = Num.subtract(endAngle, startAngle) <= 180 ? 0 : 1
	return `M ${cx} ${cy} L ${start.x} ${start.y} A ${r} ${r} 0 ${largeArc} 0 ${end.x} ${end.y} Z`
}

/** Progress arcs, in degrees, for the states drawn as a ring with a filled wedge. */
const ARC_END = new Map<WorkflowState, number>([
	["in_progress", 140],
	["in_review", 280],
	["verifying", 330],
])

/** Marks inside the filled disc of the closed states. */
const CLOSED_MARK = new Map<WorkflowState, readonly [string, boolean]>([
	["done", ["M8 12 L11 15 L16 9", true]],
	["cancelled", ["M9 9 L15 15 M15 9 L9 15", false]],
	["wontfix", ["M8 12 L16 12", false]],
])

/** One mark of the ring icon: its SVG tag and attributes, drawn the same by either framework. */
export type WorkflowRingMark = Readonly<{
	tag: "circle" | "path"
	attributes: Readonly<Record<string, string>>
}>

const circle = (attributes: Readonly<Record<string, string>>): WorkflowRingMark => ({
	tag: "circle",
	attributes,
})

/** The ring's marks for `state`: a dashed ring, a ring with a wedge, or a filled disc with a mark. */
export const workflowRingMarks = (state: WorkflowState): ReadonlyArray<WorkflowRingMark> => {
	const color = WORKFLOW_COLOR[state]
	const ring = circle({
		cx: "12",
		cy: "12",
		r: "9",
		stroke: color,
		"stroke-width": "2",
		...(state === "triage" && { "stroke-dasharray": "3 3" }),
	})
	const arcEnd = ARC_END.get(state)
	if (state === "triage") return [ring, circle({ cx: "12", cy: "12", r: "3", fill: color })]
	if (state === "todo") return [ring]
	if (arcEnd !== undefined)
		return [ring, { tag: "path", attributes: { d: describeArc(12, 12, 7, 0, arcEnd), fill: color } }]
	// The filled disc with its white mark (`regressed` falls through to won't fix's dash).
	const [d, isJoined] = CLOSED_MARK.get(state) ?? ["M8 12 L16 12", false]
	return [
		circle({ cx: "12", cy: "12", r: "10", fill: color }),
		{
			tag: "path",
			attributes: {
				d,
				stroke: "white",
				"stroke-width": "2",
				"stroke-linecap": "round",
				...(isJoined && { "stroke-linejoin": "round" }),
			},
		},
	]
}
