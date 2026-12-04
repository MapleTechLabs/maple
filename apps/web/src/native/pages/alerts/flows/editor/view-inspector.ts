// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The inspector: the step picker while it is open, the selected step's form, or the flow's steps and problems. */
import type { AlertFlowNode } from "@maple/domain/alert-flows"
import type { V2AlertFlowRun } from "@maple/domain/http/v2"
import type { View } from "@effect/ui"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { PortNodeMark } from "@maple/views/kit/flow/PortNodeCard"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { ListRow } from "@maple/views/kit/ListRow"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { runHref } from "../../../../model/alerts/flows/data"
import {
	clauseOf,
	type EditorState,
	lastRunMatchesGraph,
	type OutlineRow,
	outlineOf,
	problemsOfNode,
	runMarks,
	selectedNode,
} from "../../../../model/alerts/flows/editor-derive"
import { OUTCOME_LABEL, stepDuration } from "../../../../model/alerts/flows/run"
import { type FlowProblem, nodeOf } from "../../../../model/alerts/flows/graph"
import { KIND_META, portLabel } from "../../../../model/alerts/flows/kinds"
import { FlowEditorMessage as Msg } from "./messages"
import type { FlowEditorModel } from "./model"
import type { H } from "./view-fields"
import { type FieldsView, nodeFields } from "./view-node-fields"
import { StepPickerView } from "./view-picker"

/** What the inspector reads: the Model, the derived state, its problems and the last run. */
export type InspectorView = FieldsView &
	Readonly<{
		model: FlowEditorModel
		state: EditorState
		problems: ReadonlyArray<FlowProblem>
		lastRun: V2AlertFlowRun | null
		isLastRunLoaded: boolean
		/** The viewer may change flows; otherwise the form is drawn disabled. */
		mayManage: boolean
		/** The viewer may change flows and no create is out; otherwise the form is drawn disabled. */
		mayEdit: boolean
	}>

const Section = (h: H, title: string, children: ReadonlyArray<View.Content<Msg> | false>) =>
	VStack(h, { gap: "2.5", className: "border-b border-border-subtle px-4 py-4 last:border-b-0" }).children(
		Eyebrow(h, {}, [title]),
		...children,
	)

const ProblemRow = (h: H, problem: FlowProblem) =>
	HStack(h, { gap: "2", align: "start" }).children(
		StatusDot(h, { tone: problem.severity === "error" ? "crit" : "warn", className: "mt-1.5 shrink-0" }),
		VStack(h, { gap: "0.5", className: "min-w-0" }).children(
			Typography(h, { size: "xs", as: "p" }).children(problem.message),
			problem.nodeId !== null &&
				TextLinkButton(h, { size: "xs", className: "self-start" })
					.on("click", Msg.ClickedNode({ nodeId: problem.nodeId }))
					.children(`Show ${problem.nodeId}`),
		),
	)

const ProblemsSection = (h: H, problems: ReadonlyArray<FlowProblem>) =>
	problems.length > 0 &&
	Section(h, `Problems (${problems.length})`, [
		VStack(h, { gap: "2.5" })
			.attr("data-slot", "flow-problems")
			.children(...Arr.map(problems, (problem) => ProblemRow(h, problem))),
	])

/** Indent per decision above a step, capped so a deep flow still fits the panel. */
const OUTLINE_INDENT = 14
const OUTLINE_MAX_DEPTH = 6

/** One step of the outline: its mark, what it does, the output it hangs from; a click selects it. */
const OutlineRowView = (h: H, v: InspectorView, row: OutlineRow): ReadonlyArray<View.Content<Msg>> => {
	const node = nodeOf(v.state.graph, row.nodeId)
	if (node === undefined) return []
	const meta = KIND_META[node.kind]
	const mine = problemsOfNode(v.problems, node.id)
	const hasError = Arr.some(mine, (problem) => problem.severity === "error")
	const indent = Math.min(row.depth, OUTLINE_MAX_DEPTH) * OUTLINE_INDENT
	return [
		ListRow(h, {
			as: "button",
			density: "compact",
			leading: PortNodeMark(h, meta.icon, meta.tone),
			title:
				row.via === null
					? meta.label
					: HStack(h, { gap: "1.5" }).children(
							Badge(h, { variant: "muted", size: "sm" }).children(portLabel(row.via)),
							meta.label,
						),
			meta: clauseOf(node, v.state),
			wrapMeta: true,
			trailing: Arr.isReadonlyArrayNonEmpty(mine)
				? StatusDot(h, { tone: hasError ? "crit" : "warn" })
				: undefined,
		})
			.attr("style", styleText({ "margin-left": `${indent}px`, width: `calc(100% - ${indent}px)` }))
			.on("click", Msg.ClickedNode({ nodeId: node.id })),
	]
}

/** With nothing selected: what is wrong, then the flow as a list of steps to jump to. */
const FlowOverview = (h: H, v: InspectorView): ReadonlyArray<View.Content<Msg> | false> => {
	const rows = outlineOf(v.state.graph)
	return [
		ProblemsSection(h, v.problems),
		Section(h, rows.length === 0 ? "Steps" : `Steps (${rows.length})`, [
			rows.length === 0
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"No steps yet. Add a signal to start the flow.",
					)
				: VStack(h, { gap: "0.5", className: "-mx-2" })
						.attr("data-slot", "flow-outline")
						.children(...Arr.flatMap(rows, (row) => OutlineRowView(h, v, row))),
		]),
		Section(h, "Mode", [
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				v.model.mode !== "live"
					? "Shadow runs every node but records what it would have sent instead of sending."
					: "Live: actions send and the flow owns the incident for its rules.",
			),
			v.lastRun !== null &&
				TextLink(h, { href: runHref(v.lastRun.id), size: "xs" }).children(
					`Last run ${portLabel(v.lastRun.status)}: open its steps`,
				),
		]),
	]
}

const KindHeader = (h: H, node: AlertFlowNode) => {
	const meta = KIND_META[node.kind]
	return VStack(h, { gap: "1" }).children(
		HStack(h, { gap: "2" }).children(
			PortNodeMark(h, meta.icon, meta.tone),
			Typography(h, { size: "sm", weight: "medium" }).children(meta.palette),
			Typography(h, { size: "xs", tone: "subtle", mono: true, className: "ml-auto" }).children(node.id),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(meta.hint),
	)
}

const RetryLastRun = (h: H) =>
	Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on(
		"click",
		Msg.ClickedRetryList({ list: "lastRun" }),
	)

/** The selected step of the last run: what happened there and when. */
const RunStep = (h: H, v: InspectorView, node: AlertFlowNode): ReadonlyArray<View.Content<Msg> | false> => {
	if (Arr.contains(v.failedLists, "lastRun"))
		return [
			Typography(h, { size: "xs", tone: "warning", as: "p" }).children("Couldn't load the last run."),
			RetryLastRun(h),
		]
	if (v.lastRun === null)
		return [
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				v.isLastRunLoaded ? "This flow has not run yet" : "Loading the last run…",
			),
		]
	// The run walked another version: its steps are not this graph's, as the canvas marks say.
	if (!lastRunMatchesGraph(v.state))
		return [
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				`The last run ran on version ${v.lastRun.version}; save or revert your edits to see its steps here.`,
			),
		]
	const step = runMarks(v.lastRun).steps.get(node.id)
	if (step === undefined)
		return [
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"The last run did not reach this step",
			),
		]
	return [
		KeyValueList(h).children(
			KeyValue(h, { label: "Outcome" }, [OUTCOME_LABEL[step.outcome]]),
			KeyValue(h, { label: "Took" }, [
				step.port !== null
					? portLabel(step.port)
					: step.ended_at === null
						? "still waiting"
						: "no output",
			]),
			KeyValue(h, { label: "Time" }, [stepDuration(step.started_at, step.ended_at)]),
			step.detail !== null && KeyValue(h, { label: "Detail" }, [step.detail]),
		),
		TextLink(h, { href: runHref(v.lastRun.id), size: "xs" }).children("Open the run"),
	]
}

/** A viewer who may not change flows, or a new flow being created, shows the form disabled. */
const Settings = (h: H, v: InspectorView, node: AlertFlowNode) => {
	const fields = nodeFields(h, v, node)
	return Section(
		h,
		"Settings",
		v.mayEdit ? fields : [h.fieldset.attrs({ class: "contents", disabled: "" }).children(...fields)],
	)
}

const NodeInspector = (
	h: H,
	v: InspectorView,
	node: AlertFlowNode,
): ReadonlyArray<View.Content<Msg> | false> => {
	const problems = problemsOfNode(v.problems, node.id)
	return [
		VStack(h, { gap: "0", className: "px-4 pt-4" }).children(KindHeader(h, node)),
		...(v.model.overlay === "last_run"
			? [Section(h, "Last run", RunStep(h, v, node))]
			: [
					problems.length > 0 &&
						VStack(h, { gap: "2.5", className: "px-4 pt-3" }).children(
							...Arr.map(problems, (problem) => ProblemRow(h, problem)),
						),
					h.div
						.key(node.id)
						.class("contents")
						.children(Settings(h, v, node)),
					v.mayEdit &&
						VStack(h, { className: "px-4 py-3" }).children(
							Button(h, { variant: "destructive-ghost", size: "xs", className: "self-start" }, [
								Icon(h, "TrashIcon"),
								"Delete step",
							]).on("click", Msg.ClickedDeleteNode({ nodeId: node.id })),
						),
				]),
	]
}

export const Inspector = (h: H, v: InspectorView) =>
	VStack(h, { gap: "0", className: "min-h-0" })
		.attrs({ role: "region", "aria-label": "Inspector" })
		.children(
			...(v.model.picker !== null
				? StepPickerView(h, v.state.graph, v.model.picker)
				: Option.match(selectedNode(v.state), {
						onNone: () => FlowOverview(h, v),
						onSome: (node) => NodeInspector(h, v, node),
					})),
		)

export const VersionBadge = (h: H, version: number) =>
	Badge(h, { variant: "meta", size: "sm", mono: true }).children(`v${version}`)
