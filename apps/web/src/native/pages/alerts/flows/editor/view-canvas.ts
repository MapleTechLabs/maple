// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The flow's canvas: cards, curves, add buttons, the run overlay's marks, pan and zoom. */
import { parseEdge } from "@maple/alerting-core/flows"
import { type AlertFlowNode, alertFlowOutputPorts } from "@maple/domain/alert-flows"
import type { V2AlertFlowRun } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { CardButton } from "@maple/views/kit/CardButton"
import {
	DotBackground,
	EdgesLayer,
	FlowCanvas,
	FlowControls,
	FlowEdge,
	FlowNode,
	NodesLayer,
} from "@maple/views/kit/flow/FlowCanvas"
import { EdgeAddButton, type PortNodeCardOptions, PortNodeCard } from "@maple/views/kit/flow/PortNodeCard"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import type * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { type HandleBounds, handlePoint, type PlacedNode } from "@maple/views/service-map/xyflow/geometry"
import { getBezierPath, Position } from "@xyflow/system"
import { Array as Arr, Option } from "effect"
import {
	clauseOf,
	type EditorState,
	lastRunMatchesGraph,
	placedNodes,
	problemsOfNode,
	type RunMarks,
	runMarks,
	stepName,
} from "../../../../model/alerts/flows/editor-derive"
import { OUTCOME_LABEL, OUTCOME_TONE, stepDuration } from "../../../../model/alerts/flows/run"
import { type FlowProblem, wiredPorts } from "../../../../model/alerts/flows/graph"
import { hasInput, KIND_META, portLabel } from "../../../../model/alerts/flows/kinds"
import { FLOW_TEMPLATES } from "../../../../model/alerts/flows/templates"
import { FlowEditorMessage as Msg } from "./messages"
import type { FlowEditorModel } from "./model"
import type { H } from "./view-fields"

/** What the canvas reads: the Model, the derived state, its problems and the last run. */
export type CanvasView = Readonly<{
	model: FlowEditorModel
	state: EditorState
	problems: ReadonlyArray<FlowProblem>
	lastRun: V2AlertFlowRun | null
	/** The viewer may change flows: cards drag and connect, and the "+" buttons show. */
	mayManage: boolean
}>

/** The card's tag: a severity for actions, the mode for correlate, a managed rule's owner. */
const tagOf = (node: AlertFlowNode, v: CanvasView): string | undefined => {
	switch (node.kind) {
		case "notify":
		case "page":
			return node.severity
		case "correlate":
			return node.mode
		case "signal": {
			const row = Arr.findFirst(v.state.rules ?? [], (rule) => rule.id === node.rule_id)
			return Option.match(row, {
				onNone: () => undefined,
				onSome: (rule) =>
					rule.signal_type === "slo_burn_rate"
						? "SLO"
						: rule.signal_type === "uptime"
							? "uptime"
							: rule.signal_type === "cost_budget"
								? "budget"
								: rule.signal_type === "audit"
									? "audit"
									: undefined,
			})
		}
		default:
			return undefined
	}
}

type Card = PortNodeCardOptions<Msg>

const problemOf = (problems: ReadonlyArray<FlowProblem>): Card["problem"] => {
	const first = Arr.findFirst(problems, (problem) => problem.severity === "error").pipe(
		Option.orElse(() => Arr.head(problems)),
	)
	return Option.getOrUndefined(
		Option.map(first, (problem) => ({
			severity: problem.severity,
			message: problem.message,
			count: problems.length,
		})),
	)
}

const runNote = (marks: RunMarks, nodeId: string): Card["note"] =>
	Option.getOrUndefined(
		Option.map(Option.fromNullishOr(marks.steps.get(nodeId)), (step) => ({
			text: `${OUTCOME_LABEL[step.outcome]} · ${stepDuration(step.started_at, step.ended_at)}`,
			tone: OUTCOME_TONE[step.outcome],
		})),
	)

interface BacktestMarks {
	readonly reached: ReadonlyMap<string, number>
	readonly edges: ReadonlyMap<string, number>
}

/** Counts from the replay, current only while the graph is the one it replayed. */
const backtestOf = (model: FlowEditorModel): Option.Option<BacktestMarks> =>
	model.overlay === "backtest" && model.backtest !== null && model.backtestSeq === model.validationSeq
		? Option.some({
				reached: new Map(
					Arr.map(model.backtest.nodes, (node) => [node.node_id, node.reached] as const),
				),
				edges: new Map(
					Arr.map(
						model.backtest.edges,
						(edge) => [`${edge.from}->${edge.to}`, edge.count] as const,
					),
				),
			})
		: Option.none()

const backtestNote = (counts: BacktestMarks, nodeId: string): Card["note"] => {
	const reached = counts.reached.get(nodeId) ?? 0
	return { text: `${reached} ${reached === 1 ? "run" : "runs"}`, tone: reached > 0 ? "ok" : "muted" }
}

/** A port is taken in the replay when any of its edges carried a run. */
const portCarried = (v: CanvasView, counts: BacktestMarks, nodeId: string, port: string): boolean =>
	Arr.some(v.state.graph.edges, (edge) => {
		const parsed = parseEdge(edge)
		return (
			parsed.from === nodeId &&
			parsed.port === port &&
			(counts.edges.get(`${edge.from}->${edge.to}`) ?? 0) > 0
		)
	})

const marksOf = (v: CanvasView): Option.Option<RunMarks> =>
	v.model.overlay === "last_run" && v.lastRun !== null && lastRunMatchesGraph(v.state)
		? Option.some(runMarks(v.lastRun))
		: Option.none()

/** Placeholder text for a step whose reference is still to pick. */
const isPlaceholderOf = (node: AlertFlowNode, problems: ReadonlyArray<FlowProblem>): boolean =>
	(node.kind === "signal" ||
		node.kind === "notify" ||
		node.kind === "page" ||
		node.kind === "status_page") &&
	Arr.some(problemsOfNode(problems, node.id), (problem) => problem.code === "unset_reference")

const NodeCards = (h: H, v: CanvasView) => {
	const marks = marksOf(v)
	const counts = backtestOf(v.model)
	const positions = placedNodes(v.state)
	const wired = wiredPorts(v.state.graph)
	const isEditing = v.model.overlay === "edit" && v.mayManage
	return NodesLayer(h).children(
		...Arr.map(v.state.graph.nodes, (node, index) => {
			const meta = KIND_META[node.kind]
			const visited = Option.orElse(
				Option.map(marks, (run) => run.steps.has(node.id)),
				() => Option.map(counts, (replay) => (replay.reached.get(node.id) ?? 0) > 0),
			)
			const problem = problemOf(problemsOfNode(v.problems, node.id))
			const note = Option.getOrUndefined(
				Option.orElse(
					Option.flatMap(marks, (run) => Option.fromNullishOr(runNote(run, node.id))),
					() => Option.map(counts, (replay) => backtestNote(replay, node.id)),
				),
			)
			return FlowNode(h, {
				id: node.id,
				type: "flowStep",
				position: positions[index]?.position ?? { x: 0, y: 0 },
				measured: v.model.canvas.measured[node.id] !== undefined,
				className: isEditing ? "nopan draggable" : "nopan",
				onClick: Msg.ClickedNode({ nodeId: node.id }),
			}).children(
				...PortNodeCard(h, {
					nodeId: node.id,
					tone: meta.tone,
					icon: meta.icon,
					label: meta.label,
					tag: tagOf(node, v),
					clause: clauseOf(node, v.state),
					isPlaceholder: isPlaceholderOf(node, v.problems),
					hasInput: hasInput(node.kind),
					outputs: Arr.map(alertFlowOutputPorts(node), (port) => ({
						id: port,
						label: portLabel(port),
						isTaken:
							Option.exists(marks, (run) => run.taken.has(`${node.id}.${port}`)) ||
							Option.exists(counts, (replay) => portCarried(v, replay, node.id, port)),
						// A free output offers the next step from where it would connect.
						onAdd:
							isEditing && !wired.has(`${node.id}.${port}`)
								? Msg.ClickedAddAt({ anchor: { nodeId: node.id, port, before: null } })
								: undefined,
					})),
					isSelected: v.model.selectedId === node.id,
					isConnectable: isEditing,
					emphasis: Option.getOrUndefined(
						Option.map(visited, (isVisited) =>
							isVisited ? ("visited" as const) : ("cold" as const),
						),
					),
					problem: v.model.overlay === "edit" ? problem : undefined,
					note,
				}),
			)
		}),
	)
}

const handleOf = (placed: PlacedNode | undefined, type: HandleBounds["type"], id: string | undefined) =>
	Option.getOrUndefined(
		Arr.findFirst(
			placed?.measured?.handles ?? [],
			(handle) => handle.type === type && (id === undefined || handle.id === id),
		),
	)

interface DrawnEdge {
	readonly id: string
	readonly source: string
	readonly target: string
	readonly path: string
	readonly port: string
	/** The curve's middle, where the edit overlay's "+" sits. */
	readonly middle: { readonly x: number; readonly y: number }
	/** The replay's run count, near the output the edge leaves. */
	readonly label: Option.Option<{ readonly text: string; readonly x: number; readonly y: number }>
	readonly state: "default" | "taken" | "cold"
}

/** Each edge with its curve, its middle, the replay count and its overlay state. */
const drawnEdges = (v: CanvasView): ReadonlyArray<DrawnEdge> => {
	const placed = new Map(
		Arr.map(
			placedNodes(v.state),
			(node) => [node.id, { ...node, measured: v.model.canvas.measured[node.id] }] as const,
		),
	)
	const marks = marksOf(v)
	const counts = backtestOf(v.model)
	return Arr.flatMap(v.state.graph.edges, (edge): ReadonlyArray<DrawnEdge> => {
		const parsed = parseEdge(edge)
		const source = placed.get(parsed.from)
		const target = placed.get(parsed.to)
		const sourceHandle = handleOf(source, "source", parsed.port)
		const targetHandle = handleOf(target, "target", undefined)
		if (
			source === undefined ||
			target === undefined ||
			sourceHandle === undefined ||
			targetHandle === undefined
		)
			return []
		const from = handlePoint(source, sourceHandle)
		const to = handlePoint(target, targetHandle)
		const [path, labelX, labelY] = getBezierPath({
			sourceX: from.x,
			sourceY: from.y,
			sourcePosition: Position.Bottom,
			targetX: to.x,
			targetY: to.y,
			targetPosition: Position.Top,
		})
		const carried = Option.map(counts, (replay) => replay.edges.get(`${edge.from}->${edge.to}`) ?? 0)
		const state = Option.match(marks, {
			onNone: () =>
				Option.match(carried, {
					onNone: () => "default" as const,
					onSome: (count) => (count > 0 ? ("taken" as const) : ("cold" as const)),
				}),
			onSome: (run) =>
				run.taken.has(`${parsed.from}.${parsed.port}`) && run.steps.has(parsed.to)
					? ("taken" as const)
					: ("cold" as const),
		})
		return [
			{
				id: `${edge.from}->${edge.to}`,
				source: parsed.from,
				target: parsed.to,
				path,
				port: parsed.port,
				middle: { x: labelX, y: labelY },
				// The card names each output over its handle, so the edge carries only the count.
				label: Option.map(carried, (count) => ({
					text: String(count),
					x: (from.x + labelX) / 2,
					y: (from.y + labelY) / 2,
				})),
				state,
			},
		]
	})
}

const STROKE = {
	default: "var(--color-border-strong)",
	taken: "var(--primary)",
	cold: "var(--color-border-strong)",
} as const

const EdgesView = (h: H, edges: ReadonlyArray<DrawnEdge>) =>
	EdgesLayer(h).children(
		...Arr.map(edges, (edge) =>
			FlowEdge(
				h,
				{ id: edge.id, type: "flowStep", source: edge.source, target: edge.target, focusable: false },
				[
					h.path.attrs({
						d: edge.path,
						fill: "none",
						"stroke-dasharray": edge.state === "cold" ? "4 4" : undefined,
						style: styleText({
							stroke: STROKE[edge.state],
							"stroke-width": edge.state === "taken" ? "2" : "1.5",
						}),
					}),
				],
			),
		),
	)

const EdgeLabels = (h: H, edges: ReadonlyArray<DrawnEdge>) =>
	Arr.flatMap(edges, (edge) =>
		Option.toArray(
			Option.map(edge.label, (label) =>
				Typography(h, {
					size: "2xs",
					tone: edge.state === "taken" ? "primary" : "muted",
					className:
						"pointer-events-none absolute whitespace-nowrap rounded-sm border border-border-subtle bg-surface-float px-1 backdrop-blur-sm",
				})
					.key(edge.id)
					.attr(
						"style",
						styleText({
							transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)`,
						}),
					)
					.children(label.text),
			),
		),
	)

/** One "+" per edge while editing: the step picked from it goes between the edge's ends. */
const EdgeInserts = (h: H, v: CanvasView, edges: ReadonlyArray<DrawnEdge>) =>
	Arr.map(edges, (edge) =>
		EdgeAddButton(h, {
			key: `add:${edge.id}`,
			x: edge.middle.x,
			y: edge.middle.y,
			label: `Add a step between ${stepName(v.state.graph, edge.source)} and ${stepName(v.state.graph, edge.target)}`,
			onClick: Msg.ClickedAddAt({
				anchor: { nodeId: edge.source, port: edge.port, before: edge.target },
			}),
		}),
	)

/** A new flow's first screen: start from a signal, or from a template whose rules are still to pick. */
const FirstRun = (h: H) =>
	h.div.class("absolute inset-0 grid place-items-start overflow-y-auto p-4 sm:place-items-center").children(
		VStack(h, { gap: "5", className: "w-full max-w-xl" })
			.attr("data-slot", "flow-first-run")
			.children(
				VStack(h, { gap: "1.5" }).children(
					Typography(h, { size: "base", weight: "medium", as: "p" }).children(
						"Start with what should set this flow off",
					),
					Typography(h, { size: "ui", tone: "muted", as: "p" }).children(
						"A signal follows one of your alert rules. Every step after it decides what happens when that rule breaches.",
					),
				),
				HStack(h).children(
					Button(h, { size: "sm" }, [Icon(h, "PlusIcon"), "Add a signal"]).on(
						"click",
						Msg.ClickedAddNode({ kind: "signal" }),
					),
				),
				VStack(h, { gap: "2" }).children(
					Typography(h, { size: "xs", tone: "subtle", weight: "medium", as: "p" }).children(
						"Or start from a template",
					),
					Grid(h, { sm: 2, gap: "2" }).children(
						...Arr.map(FLOW_TEMPLATES, (template) =>
							CardButton(h, { className: "p-3 text-left" })
								.on("click", Msg.ClickedTemplate({ templateId: template.id }))
								.children(
									VStack(h, { gap: "1", align: "start" }).children(
										Typography(h, { size: "ui", weight: "medium" }).children(
											template.name,
										),
										Typography(h, { size: "xs", tone: "muted" }).children(
											template.description,
										),
									),
								),
						),
					),
				),
			),
	)

const toCanvas = (message: Canvas.Message) => Msg.GotCanvasMessage({ message })

export const FlowCanvasView = (h: H, v: CanvasView) => {
	const edges = drawnEdges(v)
	const isEditing = v.model.overlay === "edit" && v.mayManage
	const isEmpty = v.state.graph.nodes.length === 0
	return h.div
		.attrs({ class: "relative h-full min-h-0 outline-none", tabindex: "-1", "aria-label": "Flow canvas" })
		.on("keydown", ({ key }) => Msg.PressedCanvasKey({ key }))
		.children(
			FlowCanvas(h, {
				model: v.model.canvas,
				toMessage: toCanvas,
				ariaLabel: "Alert flow",
				edges: [EdgesView(h, edges)],
				nodes: [NodeCards(h, v)],
				edgeLabels: [...EdgeLabels(h, edges), ...(isEditing ? EdgeInserts(h, v, edges) : [])],
				onPaneClick: Msg.ClickedPane(),
				// The handles say whether they connect, so the canvas's gestures never remount per overlay.
				isConnectable: true,
				panels: [
					...(isEmpty ? [] : [FlowControls(h, v.model.canvas, toCanvas)]),
					DotBackground(h, v.model.canvas, 16, 1),
				],
			}),
			isEmpty && isEditing && FirstRun(h),
		)
}
