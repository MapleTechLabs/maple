import { type AlertFlowNode, alertFlowOutputPorts } from "@maple/domain/alert-flows"
import { parseEdge } from "@maple/alerting-core/flows"
import type * as Canvas from "@maple/views/service-map/xyflow/canvas"
import { type HandleBounds, handlePoint, type PlacedNode } from "@maple/views/service-map/xyflow/geometry"
import { controls, dotBackground } from "@maple/views/service-map/xyflow/panels"
import {
	edgeAddButton,
	type PortNodeCardOptions,
	portNodeCard,
} from "@maple/views/service-map/xyflow/port-node"
import { edgesLayer, flowCanvas, flowEdge, flowNode, nodesLayer } from "@maple/views/service-map/xyflow/view"
import { getBezierPath, Position } from "@xyflow/system"
import { Array as Arr, Option } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { cardButton } from "@maple/views/ui/card-button"
import { button } from "@maple/views/ui/button"
import { grid } from "@maple/views/ui/grid"
import { icon } from "@maple/views/ui/icon"
import { hstack, vstack } from "@maple/views/ui/stack"
import { typography } from "@maple/views/ui/typography"
import { type FlowProblem, wiredPorts } from "../shared/graph"
import { FLOW_TEMPLATES } from "../shared/templates"
import { hasInput, KIND_META, portLabel } from "../shared/kinds"
import {
	clauseOf,
	OUTCOME_LABEL,
	OUTCOME_TONE,
	placedNodes,
	problemsOf,
	problemsOfNode,
	type RunMarks,
	lastRunMatchesGraph,
	runMarks,
	stepDuration,
	stepName,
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

type Card = PortNodeCardOptions<Message>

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

const backtestNote = (counts: BacktestMarks, nodeId: string): Card["note"] => {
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
	const wired = wiredPorts(model.graph)
	const isEditing = model.overlay === "edit"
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
					icon: meta.icon,
					label: meta.label,
					...Option.match(Option.fromNullishOr(tagOf(node, model)), {
						onNone: () => ({}),
						onSome: (tag) => ({ tag }),
					}),
					clause: clauseOf(node, model),
					isPlaceholder,
					hasInput: hasInput(node.kind),
					outputs: Arr.map(ports, (port) => {
						const output = {
							id: port,
							label: portLabel(port),
							isTaken:
								Option.exists(marks, (run) => run.taken.has(`${node.id}.${port}`)) ||
								Option.exists(counts, (replay) => portCarried(model, replay, node.id, port)),
						}
						// A free output offers the next step from where it would connect.
						return isEditing && !wired.has(`${node.id}.${port}`)
							? {
									...output,
									onAdd: Message.ClickedAddAt({
										anchor: { nodeId: node.id, port, before: null },
									}),
								}
							: output
					}),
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
	readonly port: string
	/** The curve's middle, where the edit overlay's "+" sits. */
	readonly middle: { readonly x: number; readonly y: number }
	/** The replay's run count, near the output the edge leaves. */
	readonly label: Option.Option<{ readonly text: string; readonly x: number; readonly y: number }>
	readonly state: "default" | "taken" | "cold"
}

/** Each edge with its curve, its middle, the replay count and its overlay state. */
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

/** One "+" per edge while editing: the step picked from it goes between the edge's ends. */
const edgeInserts = (h: H, model: Model, edges: ReadonlyArray<DrawnEdge>): ReadonlyArray<Html> =>
	Arr.map(edges, (edge) =>
		edgeAddButton(h, {
			key: `add:${edge.id}`,
			x: edge.middle.x,
			y: edge.middle.y,
			label: `Add a step between ${stepName(model.graph, edge.source)} and ${stepName(model.graph, edge.target)}`,
			onClick: Message.ClickedAddAt({
				anchor: { nodeId: edge.source, port: edge.port, before: edge.target },
			}),
		}),
	)

/** A new flow's first screen: start from a signal, or from a template whose rules are still to pick. */
const firstRun = (h: H): Html =>
	h.div(
		[h.Class("absolute inset-0 grid place-items-start overflow-y-auto p-4 sm:place-items-center")],
		[
			vstack(
				h,
				{
					gap: "5",
					className: "w-full max-w-xl",
					attributes: [h.DataAttribute("slot", "flow-first-run")],
				},
				[
					vstack(h, { gap: "1.5" }, [
						typography(h, { size: "base", weight: "medium", as: "p" }, [
							"Start with what should set this flow off",
						]),
						typography(h, { size: "ui", tone: "muted", as: "p" }, [
							"A signal follows one of your alert rules. Every step after it decides what happens when that rule breaches.",
						]),
					]),
					hstack(h, {}, [
						button(
							h,
							{
								size: "sm",
								attributes: [h.OnClick(Message.ClickedAddNode({ kind: "signal" }))],
							},
							[icon(h, "PlusIcon"), "Add a signal"],
						),
					]),
					vstack(h, { gap: "2" }, [
						typography(h, { size: "xs", tone: "subtle", weight: "medium", as: "p" }, [
							"Or start from a template",
						]),
						grid(
							h,
							{ sm: 2, gap: "2" },
							Arr.map(FLOW_TEMPLATES, (template) =>
								cardButton(
									h,
									{
										onClick: Message.ClickedTemplate({ templateId: template.id }),
										className: "p-3 text-left",
									},
									[
										vstack(h, { gap: "1", align: "start" }, [
											typography(h, { size: "ui", weight: "medium" }, [template.name]),
											typography(h, { size: "xs", tone: "muted" }, [
												template.description,
											]),
										]),
									],
								),
							),
						),
					]),
				],
			),
		],
	)

/** The flow's canvas: cards, curves, add buttons, the run overlay's marks, pan and zoom. */
export const flowCanvasView = (h: H, model: Model): Html => {
	const toCanvas = (message: Canvas.Message) => Message.GotCanvasMessage({ message })
	const edges = drawnEdges(model)
	const isEditing = model.overlay === "edit"
	const isEmpty = model.graph.nodes.length === 0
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
				edgeLabels: [...edgeLabels(h, edges), ...(isEditing ? edgeInserts(h, model, edges) : [])],
				onPaneClick: Message.ClickedPane(),
				panels: [
					...(isEmpty ? [] : [controls(h, model.canvas, toCanvas)]),
					dotBackground(h, model.canvas, 16, 1),
				],
			}),
			...(isEmpty && isEditing ? [firstRun(h)] : []),
		],
	)
}
