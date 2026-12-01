import { type AlertFlowNode, alertFlowOutputPorts } from "@maple/domain/alert-flows"
import { describeNode, parseEdge } from "@maple/alerting-core/flows"
import type * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { type HandleBounds, handlePoint, type PlacedNode } from "@maple/views/service-map/xyflow/geometry"
import { controls, dotBackground } from "@maple/views/service-map/xyflow/panels"
import { type PortNodeCardOptions, portNodeCard } from "@maple/views/service-map/xyflow/port-node"
import { edgesLayer, flowCanvas, flowEdge, flowNode, nodesLayer } from "@maple/views/service-map/xyflow/view"
import { getBezierPath, Position } from "@xyflow/system"
import { Array as Arr, Option, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { typography } from "@maple/views/ui/typography"
import type { FlowProblem } from "../shared/graph"
import { hasInput, KIND_META, portLabel } from "../shared/kinds"
import {
	namesOf,
	OUTCOME_LABEL,
	OUTCOME_TONE,
	placedNodes,
	problemsOf,
	problemsOfNode,
	type RunMarks,
	lastRunMatchesGraph,
	runMarks,
	stepDuration,
} from "./derive"
import { Message, type Model } from "./model"

type H = HtmlBuilder<Message>

/** The card's tag: a severity for actions, the mode for correlate, a managed rule's owner. */
const tagOf = (node: AlertFlowNode, model: Model): string | undefined => {
	switch (node.kind) {
		case "notify":
		case "page":
			return node.severity
		case "correlate":
			return node.mode
		case "signal": {
			const row = Arr.findFirst(model.rules ?? [], (rule) => rule.id === node.rule_id)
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

/** A clause starting lower-case reads as the rest of the label's sentence; the card capitalises it. */
const clauseOf = (node: AlertFlowNode, model: Model): string => {
	const text = describeNode(node, namesOf(model))
	return node.kind === "signal" || node.kind === "notify" || node.kind === "page" || node.kind === "end"
		? Str.capitalize(text)
		: text
}

const problemOf = (problems: ReadonlyArray<FlowProblem>): PortNodeCardOptions["problem"] => {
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

const runNote = (marks: RunMarks, nodeId: string): PortNodeCardOptions["note"] =>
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
const backtestOf = (model: Model): Option.Option<BacktestMarks> =>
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

const backtestNote = (counts: BacktestMarks, nodeId: string): PortNodeCardOptions["note"] => {
	const reached = counts.reached.get(nodeId) ?? 0
	return { text: `${reached} ${reached === 1 ? "run" : "runs"}`, tone: reached > 0 ? "ok" : "muted" }
}

/** A port is taken in the replay when any of its edges carried a run. */
const portCarried = (model: Model, counts: BacktestMarks, nodeId: string, port: string): boolean =>
	Arr.some(model.graph.edges, (edge) => {
		const parsed = parseEdge(edge)
		return (
			parsed.from === nodeId &&
			parsed.port === port &&
			(counts.edges.get(`${edge.from}->${edge.to}`) ?? 0) > 0
		)
	})

const marksOf = (model: Model): Option.Option<RunMarks> =>
	model.overlay === "last_run" && model.lastRun !== null && lastRunMatchesGraph(model)
		? Option.some(runMarks(model.lastRun))
		: Option.none()

const nodeCards = (h: H, model: Model): Html => {
	const problems = problemsOf(model)
	const marks = marksOf(model)
	const counts = backtestOf(model)
	const positions = placedNodes(model)
	return nodesLayer(
		h,
		Arr.map(model.graph.nodes, (node, index) => {
			const meta = KIND_META[node.kind]
			const ports = alertFlowOutputPorts(node)
			const visited = Option.orElse(
				Option.map(marks, (run) => run.steps.has(node.id)),
				() => Option.map(counts, (replay) => (replay.reached.get(node.id) ?? 0) > 0),
			)
			const isPlaceholder =
				(node.kind === "signal" ||
					node.kind === "notify" ||
					node.kind === "page" ||
					node.kind === "status_page") &&
				Arr.some(problemsOfNode(problems, node.id), (problem) => problem.code === "unset_reference")
			return flowNode(h, {
				id: node.id,
				type: "flowStep",
				position: positions[index]?.position ?? { x: 0, y: 0 },
				measured: model.canvas.measured[node.id] !== undefined,
				className: model.overlay === "edit" ? "nopan draggable" : "nopan",
				onClick: Message.ClickedNode({ nodeId: node.id }),
				children: portNodeCard(h, {
					nodeId: node.id,
					tone: meta.tone,
					label: meta.label,
					...Option.match(Option.fromNullishOr(tagOf(node, model)), {
						onNone: () => ({}),
						onSome: (tag) => ({ tag }),
					}),
					clause: clauseOf(node, model),
					isPlaceholder,
					hasInput: hasInput(node.kind),
					outputs: Arr.map(ports, (port) => ({
						id: port,
						label: portLabel(port),
						isTaken:
							Option.exists(marks, (run) => run.taken.has(`${node.id}.${port}`)) ||
							Option.exists(counts, (replay) => portCarried(model, replay, node.id, port)),
					})),
					isSelected: model.selectedId === node.id,
					isConnectable: model.overlay === "edit",
					...Option.match(visited, {
						onNone: () => ({}),
						onSome: (isVisited) => ({
							emphasis: isVisited ? ("visited" as const) : ("cold" as const),
						}),
					}),
					...Option.match(Option.fromNullishOr(problemOf(problemsOfNode(problems, node.id))), {
						onNone: () => ({}),
						onSome: (problem) => (model.overlay === "edit" ? { problem } : {}),
					}),
					...Option.match(
						Option.orElse(
							Option.flatMap(marks, (run) => Option.fromNullishOr(runNote(run, node.id))),
							() => Option.map(counts, (replay) => backtestNote(replay, node.id)),
						),
						{ onNone: () => ({}), onSome: (note) => ({ note }) },
					),
				}),
			})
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
	readonly label: Option.Option<{ readonly text: string; readonly x: number; readonly y: number }>
	readonly state: "default" | "taken" | "cold"
}

const isMultiPort = (node: Option.Option<AlertFlowNode>): boolean =>
	Option.exists(node, (found) => alertFlowOutputPorts(found).length > 1)

/** Each edge with its curve, the port label for a multi-output source, and its overlay state. */
const drawnEdges = (model: Model): ReadonlyArray<DrawnEdge> => {
	const placed = new Map(
		Arr.map(
			placedNodes(model),
			(node) => [node.id, { ...node, measured: model.canvas.measured[node.id] }] as const,
		),
	)
	const marks = marksOf(model)
	const counts = backtestOf(model)
	return Arr.flatMap(model.graph.edges, (edge): ReadonlyArray<DrawnEdge> => {
		const parsed = parseEdge(edge)
		const sourceNode = Arr.findFirst(model.graph.nodes, (node) => node.id === parsed.from)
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
		const isMulti = Option.exists(sourceNode, (node) => alertFlowOutputPorts(node).length > 1)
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
		const portText = isMultiPort(sourceNode) ? `${portLabel(parsed.port)} ` : ""
		return [
			{
				id: `${edge.from}->${edge.to}`,
				source: parsed.from,
				target: parsed.to,
				path,
				label: Option.isSome(carried)
					? Option.some({
							text: `${portText}${Option.getOrElse(carried, () => 0)}`,
							x: (from.x + labelX) / 2,
							y: (from.y + labelY) / 2,
						})
					: isMulti
						? Option.some({
								text: portLabel(parsed.port),
								x: (from.x + labelX) / 2,
								y: (from.y + labelY) / 2,
							})
						: Option.none(),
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

const edgesView = (h: H, edges: ReadonlyArray<DrawnEdge>): Html =>
	edgesLayer(
		h,
		Arr.map(edges, (edge) =>
			flowEdge(h, {
				id: edge.id,
				type: "flowStep",
				source: edge.source,
				target: edge.target,
				focusable: false,
				children: [
					h.path([
						h.Attribute("d", edge.path),
						h.Attribute("fill", "none"),
						...(edge.state === "cold" ? [h.Attribute("stroke-dasharray", "4 4")] : []),
						h.Style({
							stroke: STROKE[edge.state],
							"stroke-width": edge.state === "taken" ? "2" : "1.5",
						}),
					]),
				],
			}),
		),
	)

const edgeLabels = (h: H, edges: ReadonlyArray<DrawnEdge>): ReadonlyArray<Html> =>
	Arr.flatMap(edges, (edge) =>
		Option.toArray(
			Option.map(edge.label, (label) =>
				typography(
					h,
					{
						size: "2xs",
						tone: edge.state === "taken" ? "primary" : "muted",
						className:
							"pointer-events-none absolute whitespace-nowrap rounded-sm border border-border-subtle bg-surface-float px-1 backdrop-blur-sm",
						attributes: [
							h.Key(edge.id),
							h.Style({
								transform: `translate(-50%, -50%) translate(${label.x}px, ${label.y}px)`,
							}),
						],
					},
					[label.text],
				),
			),
		),
	)

/** The flow's canvas: cards, curves with port labels, the run overlay's marks, pan and zoom. */
export const flowCanvasView = (h: H, model: Model): Html => {
	const toCanvas = (message: Canvas.Message) => Message.GotCanvasMessage({ message })
	const edges = drawnEdges(model)
	return h.div(
		[
			h.Class("relative h-full min-h-0 outline-none"),
			h.Tabindex(-1),
			h.AriaLabel("Flow canvas"),
			h.OnKeyDown((key) => Message.PressedCanvasKey({ key })),
		],
		[
			flowCanvas(h, {
				model: model.canvas,
				toMessage: toCanvas,
				ariaLabel: "Alert flow",
				edges: edgesView(h, edges),
				nodes: nodeCards(h, model),
				edgeLabels: edgeLabels(h, edges),
				onPaneClick: Message.ClickedPane(),
				panels: [controls(h, model.canvas, toCanvas), dotBackground(h, model.canvas, 16, 1)],
			}),
		],
	)
}
