import type { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { alert, alertAction, alertDescription } from "@maple/views/ui/alert"
import { button } from "@maple/views/ui/button"
import { badge } from "@maple/views/ui/display"
import { errorState } from "@maple/views/ui/error-state"
import { keyValue, keyValueList } from "@maple/views/ui/key-value"
import { panel, panelHeader } from "@maple/views/ui/panel"
import { skeleton } from "@maple/views/ui/skeleton"
import { hstack, vstack } from "@maple/views/ui/stack"
import { statusDot } from "@maple/views/ui/status-dot"
import {
	table,
	tableBody,
	tableCell,
	tableHead,
	tableHeader,
	tableRow,
	wrappingTableCell,
} from "@maple/views/ui/table"
import { textLink } from "@maple/views/ui/text-link"
import { timestamp } from "@maple/views/ui/timestamp"
import { typography } from "@maple/views/ui/typography"
import { portNodeToneClass } from "@maple/views/service-map/xyflow/port-node"
import { Array as Arr, Option, String as Str } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { PageViewInputs } from "../../../contract"
import { incidentHref } from "../../../kit/alert-links"
import { dashboardPage } from "../../../kit/dashboard-page"
import { detailTitle } from "../../../kit/detail-header"
import { jsonBlock, prettyJson } from "../../../kit/json-block"
import { resourceNotFound } from "../../../kit/resource-not-found"
import { OUTCOME_LABEL, OUTCOME_TONE, stepDuration } from "../editor/derive"
import { flowHref, flowsHref } from "../shared/data"
import { isoMs, KIND_META, portLabel } from "../shared/kinds"
import { Message, type Model } from "./model"

type H = HtmlBuilder<Message>

const STATUS_BADGE = {
	running: "live",
	incident_open: "crit",
	completed: "ok",
	suppressed: "muted",
	cancelled: "muted",
	failed: "crit",
} as const satisfies Record<V2AlertFlowRun["status"], "live" | "crit" | "ok" | "muted">

/** Where a step sits in the run, as left offset and width percentages of the whole run. */
export const stepBar = (
	run: Pick<V2AlertFlowRun, "started_at" | "ended_at" | "steps">,
	step: V2AlertFlowRun["steps"][number],
): { readonly left: number; readonly width: number } => {
	const start = isoMs(run.started_at)
	const ends = Arr.map(run.steps, (s) => isoMs(s.ended_at ?? s.started_at))
	const end = Math.max(isoMs(run.ended_at ?? run.started_at), ...ends, start + 1)
	const total = end - start
	const from = isoMs(step.started_at) - start
	const to = isoMs(step.ended_at ?? run.ended_at ?? step.started_at) - start
	const left = Math.min(99, Math.max(0, (from / total) * 100))
	return { left, width: Math.max(1, Math.min(100 - left, ((to - from) / total) * 100)) }
}

const kindOf = (flow: V2AlertFlow | null, nodeId: string) =>
	Option.flatMap(Option.fromNullishOr(flow), (f) =>
		Arr.findFirst(f.graph.nodes, (node) => node.id === nodeId),
	)

const stepRow = (
	h: H,
	model: Model,
	run: V2AlertFlowRun,
	step: V2AlertFlowRun["steps"][number],
	index: number,
): Html => {
	const node = kindOf(model.flow, step.node_id)
	const bar = stepBar(run, step)
	return tableRow(
		h,
		[
			tableCell(h, [
				hstack(h, { gap: "2", className: "min-w-0" }, [
					...Option.toArray(
						Option.map(node, (n) =>
							statusDot(h, {
								tone: "custom",
								className: portNodeToneClass(KIND_META[n.kind].tone),
							}),
						),
					),
					vstack(h, { gap: "0", className: "min-w-0" }, [
						typography(h, { size: "xs", weight: "medium" }, [
							Option.match(node, {
								onNone: () => "Step",
								onSome: (n) => KIND_META[n.kind].label,
							}),
						]),
						typography(h, { size: "2xs", tone: "subtle", mono: true }, [step.node_id]),
					]),
				]),
			]),
			tableCell(h, [
				badge(h, { variant: OUTCOME_TONE[step.outcome], size: "sm" }, [OUTCOME_LABEL[step.outcome]]),
			]),
			tableCell(h, [
				typography(h, { size: "xs", tone: "muted" }, [
					step.ended_at === null
						? "waiting"
						: step.port === null
							? "no output"
							: portLabel(step.port),
				]),
			]),
			wrappingTableCell(h, [typography(h, { size: "xs", tone: "muted" }, [step.detail ?? ""])]),
			tableCell(h, [
				vstack(h, { gap: "1", className: "w-40" }, [
					h.div(
						[h.Class("relative h-1.5 w-full rounded-2xs bg-surface-sunken"), h.AriaHidden(true)],
						[
							h.div([
								h.Class("absolute inset-y-0 rounded-2xs bg-primary"),
								h.Style({ left: `${bar.left}%`, width: `${bar.width}%` }),
							]),
						],
					),
					typography(h, { size: "2xs", tone: "muted", numeric: true }, [
						stepDuration(step.started_at, step.ended_at),
					]),
				]),
			]),
		],
		undefined,
		[h.Key(`${step.node_id}-${index}`)],
	)
}

const stepsPanel = (h: H, model: Model, run: V2AlertFlowRun): Html =>
	panel(h, {}, [
		panelHeader(h, {
			title: "Steps",
			description: "Each node the run reached, the output it took and how long it held the run.",
		}),
		run.steps.length === 0
			? typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 py-3" }, ["No steps yet"])
			: table(h, { variant: "bare", ariaLabel: "Run steps" }, [
					tableHeader(h, [
						tableRow(h, [
							tableHead(h, ["Step"]),
							tableHead(h, ["Outcome"]),
							tableHead(h, ["Took"]),
							tableHead(h, ["Detail"]),
							tableHead(h, ["Timing"]),
						]),
					]),
					tableBody(
						h,
						Arr.map(run.steps, (step, index) => stepRow(h, model, run, step, index)),
					),
				]),
	])

const runBody = (h: H, model: Model, run: V2AlertFlowRun, timeZone: string): ReadonlyArray<Html> => [
	keyValueList(h, { layout: "grid" }, [
		keyValue(h, { label: "Flow" }, [
			textLink(h, { href: flowHref(run.flow_id) }, [model.flow?.name ?? "Open the flow"]),
		]),
		keyValue(h, { label: "Version" }, [`v${run.version}`]),
		keyValue(h, { label: "Mode" }, [run.mode !== "live" ? "Shadow, nothing was sent" : "Live"]),
		keyValue(h, { label: "Group", mono: true }, [run.group_key === "" ? "all" : run.group_key]),
		keyValue(h, { label: "Started" }, [timestamp(h, { value: run.started_at, timeZone })]),
		keyValue(h, { label: "Incident" }, [
			run.incident_id === null
				? typography(h, { size: "xs", tone: "subtle" }, ["None opened"])
				: textLink(h, { href: incidentHref(run.incident_id) }, ["Open the incident"]),
		]),
	]),
	stepsPanel(h, model, run),
	panel(h, {}, [
		panelHeader(h, {
			title: "Context",
			description:
				"What branches and notifications read: trigger and signal values, gathered counts, the diagnosis.",
		}),
		vstack(h, { className: "p-4" }, [jsonBlock(h, prettyJson(run.context))]),
	]),
]

export const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	if (model.load === "Missing")
		return dashboardPage(h, {}, [
			resourceNotFound(h, {
				title: "This run is unavailable",
				description: "It may belong to a deleted flow, or to a different organization.",
				back: { href: flowsHref(), label: "View flows" },
			}),
		])
	if (model.load === "Failed" && model.failure !== null)
		return dashboardPage(h, {}, [
			errorState(h, {
				failure: model.failure,
				title: "Couldn't load this run",
				onRetry: Message.ClickedRetry(),
			}),
		])
	const run = model.run
	return dashboardPage(
		h,
		{
			titleContent: detailTitle(h, {
				kind: ["Flow run"],
				title: [model.flow?.name ?? "Alert flow run"],
				adornment:
					run === null
						? []
						: [
								badge(h, { variant: STATUS_BADGE[run.status], size: "sm" }, [
									Str.replaceAll("_", " ")(run.status),
								]),
							],
			}),
			gap: "md",
		},
		run === null
			? [skeleton(h, "h-64 w-full")]
			: [
					...(model.isFlowFailed
						? [
								alert(h, { variant: "warn" }, [
									alertDescription(h, [
										"Couldn't load this run's flow, so its steps show without their names and kinds.",
									]),
									alertAction(h, [
										button(
											h,
											{
												size: "sm",
												variant: "outline",
												attributes: [h.OnClick(Message.ClickedRetryFlow())],
											},
											["Try again"],
										),
									]),
								]),
							]
						: []),
					...runBody(h, model, run, inputs.context.timeZone),
				],
	)
})
