import type { AlertFlowNode } from "@maple/domain/alert-flows"
import { portNodeMark } from "@maple/views/service-map/xyflow/port-node"
import { button } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { keyValue, keyValueList } from "@maple/views/ui/key-value"
import { listRow } from "@maple/views/ui/list-row"
import { hstack, vstack } from "@maple/views/ui/stack"
import { statusDot } from "@maple/views/ui/status-dot"
import { textLink } from "@maple/views/ui/text-link"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr, Option } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { runHref } from "../shared/data"
import { type FlowProblem, nodeOf } from "../shared/graph"
import { KIND_META, portLabel } from "../shared/kinds"
import {
	clauseOf,
	lastRunMatchesGraph,
	OUTCOME_LABEL,
	type OutlineRow,
	outlineOf,
	problemsOf,
	problemsOfNode,
	runMarks,
	selectedNode,
	stepDuration,
} from "./derive"
import { Message, type Model } from "./model"
import type { InspectorSlot } from "./command"
import { nodeFields } from "./view-node-fields"
import { stepPicker } from "./view-picker"

type H = HtmlBuilder<Message>

const section = (h: H, title: string, children: ReadonlyArray<Html>): Html =>
	vstack(h, { gap: "2.5", className: "border-b border-border-subtle px-4 py-4 last:border-b-0" }, [
		eyebrow(h, {}, [title]),
		...children,
	])

const problemRow = (h: H, problem: FlowProblem): Html =>
	hstack(h, { gap: "2", align: "start" }, [
		statusDot(h, { tone: problem.severity === "error" ? "crit" : "warn", className: "mt-1.5 shrink-0" }),
		vstack(h, { gap: "0.5", className: "min-w-0" }, [
			typography(h, { size: "xs", as: "p" }, [problem.message]),
			...(problem.nodeId === null
				? []
				: [
						textLink(
							h,
							{
								size: "xs",
								className: "self-start",
								onClick: Message.ClickedNode({ nodeId: problem.nodeId }),
							},
							[`Show ${problem.nodeId}`],
						),
					]),
		]),
	])

const problemsSection = (h: H, problems: ReadonlyArray<FlowProblem>): ReadonlyArray<Html> =>
	problems.length === 0
		? []
		: [
				section(h, `Problems (${problems.length})`, [
					vstack(
						h,
						{ gap: "2.5", attributes: [h.DataAttribute("slot", "flow-problems")] },
						Arr.map(problems, (problem) => problemRow(h, problem)),
					),
				]),
			]

/** Indent per decision above a step, capped so a deep flow still fits the panel. */
const OUTLINE_INDENT = 14
const OUTLINE_MAX_DEPTH = 6

/** One step of the outline: its mark, what it does, the output it hangs from; a click selects it. */
const outlineRow = (
	h: H,
	model: Model,
	row: OutlineRow,
	problems: ReadonlyArray<FlowProblem>,
): ReadonlyArray<Html> => {
	const node = nodeOf(model.graph, row.nodeId)
	if (node === undefined) return []
	const meta = KIND_META[node.kind]
	const mine = problemsOfNode(problems, node.id)
	const hasError = Arr.some(mine, (problem) => problem.severity === "error")
	const indent = Math.min(row.depth, OUTLINE_MAX_DEPTH) * OUTLINE_INDENT
	const step = {
		density: "compact",
		leading: portNodeMark(h, meta.icon, meta.tone),
		title:
			row.via === null
				? meta.label
				: hstack(h, { gap: "1.5" }, [
						badge(h, { variant: "muted", size: "sm" }, [portLabel(row.via)]),
						meta.label,
					]),
		meta: clauseOf(node, model),
		wrapMeta: true,
		onClick: Message.ClickedNode({ nodeId: node.id }),
	} as const
	return [
		listRow(
			h,
			Arr.isReadonlyArrayNonEmpty(mine)
				? { ...step, trailing: statusDot(h, { tone: hasError ? "crit" : "warn" }) }
				: step,
			[
				h.Style({
					"margin-left": `${indent}px`,
					width: `calc(100% - ${indent}px)`,
				}),
			],
		),
	]
}

/** With nothing selected: what is wrong, then the flow as a list of steps to jump to. */
const flowOverview = (h: H, model: Model): ReadonlyArray<Html> => {
	const problems = problemsOf(model)
	const rows = outlineOf(model.graph)
	return [
		...problemsSection(h, problems),
		section(h, rows.length === 0 ? "Steps" : `Steps (${rows.length})`, [
			rows.length === 0
				? typography(h, { size: "xs", tone: "muted", as: "p" }, [
						"No steps yet. Add a signal to start the flow.",
					])
				: vstack(
						h,
						{
							gap: "0.5",
							className: "-mx-2",
							attributes: [h.DataAttribute("slot", "flow-outline")],
						},
						Arr.flatMap(rows, (row) => outlineRow(h, model, row, problems)),
					),
		]),
		section(h, "Mode", [
			typography(h, { size: "xs", tone: "muted", as: "p" }, [
				model.mode !== "live"
					? "Shadow runs every node but records what it would have sent instead of sending."
					: "Live: actions send and the flow owns the incident for its rules.",
			]),
			...(model.lastRun === null
				? []
				: [
						textLink(h, { href: runHref(model.lastRun.id), size: "xs" }, [
							`Last run ${portLabel(model.lastRun.status)}: open its steps`,
						]),
					]),
		]),
	]
}

const kindHeader = (h: H, node: AlertFlowNode): Html => {
	const meta = KIND_META[node.kind]
	return vstack(h, { gap: "1" }, [
		hstack(h, { gap: "2" }, [
			portNodeMark(h, meta.icon, meta.tone),
			typography(h, { size: "sm", weight: "medium" }, [meta.palette]),
			typography(h, { size: "xs", tone: "subtle", mono: true, className: "ml-auto" }, [node.id]),
		]),
		typography(h, { size: "xs", tone: "muted", as: "p" }, [meta.hint]),
	])
}

/** The selected step of the last run: what happened there and when. */
const runStep = (h: H, model: Model, node: AlertFlowNode): ReadonlyArray<Html> => {
	if (Arr.contains(model.failedLists, "lastRun"))
		return [
			typography(h, { size: "xs", tone: "warning", as: "p" }, ["Couldn't load the last run."]),
			button(
				h,
				{
					size: "sm",
					variant: "outline",
					attributes: [h.OnClick(Message.ClickedRetryList({ list: "lastRun" }))],
				},
				["Try again"],
			),
		]
	if (model.lastRun === null)
		return [
			typography(h, { size: "xs", tone: "muted", as: "p" }, [
				model.isLastRunLoaded ? "This flow has not run yet" : "Loading the last run…",
			]),
		]
	// The run walked another version: its steps are not this graph's, as the canvas marks say.
	if (!lastRunMatchesGraph(model))
		return [
			typography(h, { size: "xs", tone: "muted", as: "p" }, [
				`The last run ran on version ${model.lastRun.version}; save or revert your edits to see its steps here.`,
			]),
		]
	const step = runMarks(model.lastRun).steps.get(node.id)
	if (step === undefined)
		return [
			typography(h, { size: "xs", tone: "muted", as: "p" }, ["The last run did not reach this step"]),
		]
	return [
		keyValueList(h, {}, [
			keyValue(h, { label: "Outcome" }, [OUTCOME_LABEL[step.outcome]]),
			keyValue(h, { label: "Took" }, [
				step.port !== null
					? portLabel(step.port)
					: step.ended_at === null
						? "still waiting"
						: "no output",
			]),
			keyValue(h, { label: "Time" }, [stepDuration(step.started_at, step.ended_at)]),
			...(step.detail === null ? [] : [keyValue(h, { label: "Detail" }, [step.detail])]),
		]),
		textLink(h, { href: runHref(model.lastRun.id), size: "xs" }, ["Open the run"]),
	]
}

const nodeInspector = (h: H, model: Model, node: AlertFlowNode): ReadonlyArray<Html> => {
	const problems = problemsOfNode(problemsOf(model), node.id)
	return [
		vstack(h, { gap: "0", className: "px-4 pt-4" }, [kindHeader(h, node)]),
		...(model.overlay === "last_run"
			? [section(h, "Last run", runStep(h, model, node))]
			: [
					...(problems.length === 0
						? []
						: [
								vstack(
									h,
									{ gap: "2.5", className: "px-4 pt-3" },
									Arr.map(problems, (problem) => problemRow(h, problem)),
								),
							]),
					h.keyed("div")(
						node.id,
						[h.Class("contents")],
						[section(h, "Settings", nodeFields(h, model, node))],
					),
					vstack(h, { className: "px-4 py-3" }, [
						button(
							h,
							{
								variant: "destructive-ghost",
								size: "xs",
								className: "self-start",
								attributes: [h.OnClick(Message.ClickedDeleteNode({ nodeId: node.id }))],
							},
							[icon(h, "TrashIcon"), "Delete step"],
						),
					]),
				]),
	]
}

/** The right-hand inspector: the step picker while it is open, the selected node's form, or the flow's steps and problems. */
export const inspector = (h: H, model: Model, slot: InspectorSlot): Html =>
	vstack(
		h,
		{ gap: "0", className: "min-h-0", attributes: [h.Role("region"), h.AriaLabel("Inspector")] },
		model.picker !== null
			? stepPicker(h, model, model.picker, slot)
			: Option.match(selectedNode(model), {
					onNone: () => flowOverview(h, model),
					onSome: (node) => nodeInspector(h, model, node),
				}),
	)

export const versionBadge = (h: H, model: Model): ReadonlyArray<Html> =>
	model.saved === null
		? []
		: [badge(h, { variant: "meta", size: "sm", mono: true }, [`v${model.saved.version}`])]
