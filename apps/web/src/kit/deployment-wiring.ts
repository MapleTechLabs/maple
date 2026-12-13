import { abs, floor } from "@maple/math"
import type { DeploymentEdge, DeploymentEdgeKind, DeploymentResource } from "@maple/domain/deployments"
import { resourceKind } from "./deployment-resources"
import { Number as Num, Array as Arr, Order, String as Str } from "effect"

// The runtime wiring a deploy declared, laid out as two columns: what binds on the left (Workers,
// and queues that feed a consumer), what is bound on the right. An edge between two left-hand
// nodes (a service binding, a queue to its consumer) is drawn as an arc on the left.

export const WIRING_WIDTH = 450
const ROW = 36
const PAD = 8
const LEFT_X = 128
const RIGHT_X = 286

export type WiringTone = "service" | "queue" | "storage" | "database" | "object" | "workflow" | "other"

const TONE = {
	depends_on: "other",
	service: "service",
	queue: "queue",
	queue_consumer: "queue",
	r2_bucket: "storage",
	kv_namespace: "storage",
	hyperdrive: "database",
	durable_object: "object",
	workflow: "workflow",
	ai: "other",
	send_email: "other",
	other: "other",
} as const satisfies Record<DeploymentEdgeKind, WiringTone>

export const WIRING_KIND_LABEL = {
	depends_on: "Depends on",
	service: "Service binding",
	queue: "Queue",
	queue_consumer: "Consumes",
	r2_bucket: "R2",
	kv_namespace: "KV",
	hyperdrive: "Hyperdrive",
	durable_object: "Durable Object",
	workflow: "Workflow",
	ai: "Workers AI",
	send_email: "Email",
	other: "Other",
} as const satisfies Record<DeploymentEdgeKind, string>

export type WiringNode = Readonly<{
	id: string
	label: string
	y: number
	external: boolean
	service: string | null
	kind: string | null
}>
export type WiringPath = Readonly<{ d: string; tone: WiringTone; title: string }>
export type WiringLayout = Readonly<{
	width: number
	height: number
	leftX: number
	rightX: number
	sources: ReadonlyArray<WiringNode>
	targets: ReadonlyArray<WiringNode>
	paths: ReadonlyArray<WiringPath>
	tones: ReadonlyArray<WiringTone>
}>

const EXTERNAL = "external:"

/** A target's display name: `external:hyperdrive/<id>` reads as `Hyperdrive <id prefix>`. */
export const wiringLabel = (id: string): string =>
	Str.startsWith(`${EXTERNAL}hyperdrive/`)(id)
		? `Hyperdrive ${Str.slice(20, 26)(id)}`
		: Str.startsWith(EXTERNAL)(id)
			? Str.slice(EXTERNAL.length)(id)
			: id

/** Gap between a column's dot and its label, in view units. */
export const LABEL_GAP = 10
/** A generous glyph advance at `text-2xs` (11px), so the widest names still fit. */
const LABEL_CHAR_PX = 6.5

/** How many characters fit beside a column: left labels end at the dot, right ones start there. */
export const labelChars = (x: number, anchor: "start" | "end", width: number = WIRING_WIDTH): number =>
	floor(
		Num.divideUnsafe(
			anchor === "end" ? Num.subtract(x, LABEL_GAP) : Num.subtract(Num.subtract(width, x), LABEL_GAP),
			LABEL_CHAR_PX,
		),
	)

/** The label cut to `chars`, ending in an ellipsis when cut; the full name is in the list below. */
export const fitLabel = (text: string, chars: number): string =>
	text.length <= chars ? text : `${Str.slice(0, Num.decrement(chars))(text)}…`

/** Runtime edges only: deploy-time `depends_on` ordering is not wiring. */
export const runtimeEdges = (edges: ReadonlyArray<DeploymentEdge>): ReadonlyArray<DeploymentEdge> =>
	Arr.filter(edges, (e) => e.kind !== "depends_on")

const byExternalThenName = Order.combine(
	Order.mapInput(Order.Boolean, (id: string) => Str.startsWith(EXTERNAL)(id)),
	Order.String,
)

export const wiringLayout = (
	resources: ReadonlyArray<DeploymentResource>,
	edges: ReadonlyArray<DeploymentEdge>,
): WiringLayout => {
	const runtime = runtimeEdges(edges)
	const byId = new Map(Arr.map(resources, (r) => [r.fqn, r] as const))
	const kindOf = (id: string) => {
		const r = byId.get(id)
		return r ? resourceKind(r.type).label : null
	}
	const sourceIds = Arr.sort(Arr.dedupe(Arr.map(runtime, (e) => e.from)), Order.String)
	const sourceSet = new Set(sourceIds)
	const targetIds = Arr.sort(
		Arr.dedupe(
			Arr.filter(
				Arr.map(runtime, (e) => e.to),
				(id) => !sourceSet.has(id),
			),
		),
		byExternalThenName,
	)
	const yOf = (index: number) => Num.sum(Num.sum(PAD, Num.multiply(index, ROW)), Num.divideUnsafe(ROW, 2))
	const node = (id: string, index: number): WiringNode => ({
		id,
		label: wiringLabel(id),
		y: yOf(index),
		external: Str.startsWith(EXTERNAL)(id),
		service: byId.get(id)?.service ?? null,
		kind: kindOf(id),
	})
	const sources = Arr.map(sourceIds, node)
	const targets = Arr.map(targetIds, node)
	const ySource = new Map(Arr.map(sources, (n) => [n.id, n.y] as const))
	const yTarget = new Map(Arr.map(targets, (n) => [n.id, n.y] as const))
	const mid = Num.divideUnsafe(Num.sum(LEFT_X, RIGHT_X), 2)
	const paths = Arr.map(runtime, (e): WiringPath => {
		const y1 = ySource.get(e.from) ?? 0
		const title = `${wiringLabel(e.from)} → ${wiringLabel(e.to)} (${e.via ?? WIRING_KIND_LABEL[e.kind]})`
		const tone = TONE[e.kind]
		const arcTo = ySource.get(e.to)
		if (arcTo !== undefined) {
			// Bulges with the distance, but never past the middle, so a long arc stays in the view.
			const bend = Num.ReducerMin.combine(
				Num.sum(Num.sum(LEFT_X, 40), Num.multiply(abs(Num.subtract(arcTo, y1)), 0.25)),
				mid,
			)
			return {
				d: `M${Num.sum(LEFT_X, 4)} ${y1} C${bend} ${y1} ${bend} ${arcTo} ${Num.sum(LEFT_X, 4)} ${arcTo}`,
				tone,
				title,
			}
		}
		const y2 = yTarget.get(e.to) ?? 0
		return {
			d: `M${Num.sum(LEFT_X, 4)} ${y1} C${mid} ${y1} ${mid} ${y2} ${Num.subtract(RIGHT_X, 4)} ${y2}`,
			tone,
			title,
		}
	})
	return {
		width: WIRING_WIDTH,
		height: Num.sum(
			Num.multiply(PAD, 2),
			Num.multiply(Num.ReducerMax.combineAll([sources.length, targets.length, 1]), ROW),
		),
		leftX: LEFT_X,
		rightX: RIGHT_X,
		sources,
		targets,
		paths,
		tones: Arr.dedupe(Arr.map(paths, (p) => p.tone)),
	}
}
