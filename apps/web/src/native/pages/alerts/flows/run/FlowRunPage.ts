// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/alerts/flows/runs/:runId`: one run's steps, in order, and the context its branches read. */
import type { V2AlertFlow, V2AlertFlowRun } from "@maple/domain/http/v2"
import { Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { portNodeToneClass } from "@maple/views/kit/flow/PortNodeCard"
import { Alert, AlertAction, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer } from "../../../../app-requests"
import type { BreadcrumbEntry } from "../../../../breadcrumb"
import { reportBreadcrumbs } from "../../../../chrome"
import { nativePageProps } from "../../../../context"
import { JsonBlock } from "../../../../kit/AuditMarks"
import { DashboardPage } from "../../../../kit/DashboardPage"
import { DetailTitle } from "../../../../kit/DetailHeader"
import { ResourceNotFound } from "../../../../kit/ResourceNotFound"
import { flowHref, flowsHref, runIdFromUrl } from "../../../../model/alerts/flows/data"
import { KIND_META } from "../../../../model/alerts/flows/kinds"
import {
	nodeOfStep,
	OUTCOME_LABEL,
	OUTCOME_TONE,
	RUN_NOT_FOUND_CODE,
	RUN_STATUS_BADGE,
	type RunFlowState,
	runFlowState,
	stepBar,
	stepDuration,
	stepTook,
} from "../../../../model/alerts/flows/run"
import { incidentHref } from "../../../../model/kit/alert-links"
import { prettyJson } from "../../../../model/kit/json-block"
import { RefreshAlertFlows, RetrieveAlertFlow, RetrieveAlertFlowRun } from "../../../../queries/alert-flows"

/** `runId` is the URL's raw id; one that does not decode is no run's. */
export const FlowRunProps = nativePageProps({ runId: Schema.String })
export type FlowRunProps = typeof FlowRunProps.Type

export const RUN_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Alerts", href: "/alerts" },
	{ label: "Flows", href: flowsHref() },
]

export const FlowRunMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	/** The run read, its flow did not: read the flow again. */
	ClickedRetryFlow: {},
})
export type FlowRunMessage = typeof FlowRunMessage.Type
const Msg = FlowRunMessage

const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

export const FlowRunDef = Html.component({
	name: "AlertFlowRunPage",
	props: FlowRunProps,
	model: Schema.Struct({}),
	message: Msg,
	queries: {
		run: {
			query: RetrieveAlertFlowRun,
			args: ({ props }) =>
				Option.match(runIdFromUrl(props.runId), {
					onNone: () => undefined,
					onSome: (runId) => ({ orgId: props.context.orgId, runId }),
				}),
		},
		// The flow names the run and each step's kind; it is read once the run says which.
		flow: {
			query: RetrieveAlertFlow,
			args: ({ props, queries }) => {
				const run = valueOf(queries.run)
				return run === null ? undefined : { orgId: props.context.orgId, flowId: run.flow_id }
			},
		},
	},
})

type Queries = Parameters<Parameters<typeof FlowRunDef.view>[0]>[0]["queries"]
type H = Html.H<FlowRunMessage>
type Step = V2AlertFlowRun["steps"][number]

/** The run's flow: read, deleted, failed or loading. */
export const flowStateOf = (queries: Pick<Queries, "flow">): RunFlowState =>
	runFlowState(valueOf(queries.flow), failureOf(queries.flow))

const flowOf = (state: RunFlowState): V2AlertFlow | null => (state._tag === "Read" ? state.flow : null)

const breadcrumbsOf = (state: RunFlowState): ReadonlyArray<BreadcrumbEntry> => [
	...RUN_BREADCRUMBS,
	{ label: flowOf(state)?.name ?? "Run" },
]

const TimingBar = (h: H, run: V2AlertFlowRun, step: Step) => {
	const bar = stepBar(run, step)
	return VStack(h, { gap: "1", className: "w-40" }).children(
		h.div
			.attrs({ class: "relative h-1.5 w-full rounded-2xs bg-surface-sunken", "aria-hidden": "true" })
			.children(
				h.div.attrs({
					class: "absolute inset-y-0 rounded-2xs bg-primary",
					style: styleText({ left: `${bar.left}%`, width: `${bar.width}%` }),
				}),
			),
		Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
			stepDuration(step.started_at, step.ended_at),
		),
	)
}

const StepRow = (h: H, run: V2AlertFlowRun, flow: V2AlertFlow | null, step: Step, index: number) => {
	const node = nodeOfStep(flow, step.node_id)
	return TableRow(h)
		.key(`${step.node_id}-${index}`)
		.children(
			TableCell(h).children(
				HStack(h, { gap: "2", className: "min-w-0" }).children(
					Option.match(node, {
						onNone: () => null,
						onSome: (n) =>
							StatusDot(h, {
								tone: "custom",
								className: portNodeToneClass(KIND_META[n.kind].tone),
							}),
					}),
					VStack(h, { gap: "0", className: "min-w-0" }).children(
						Typography(h, { size: "xs", weight: "medium" }).children(
							Option.match(node, {
								onNone: () => "Step",
								onSome: (n) => KIND_META[n.kind].label,
							}),
						),
						Typography(h, { size: "2xs", tone: "subtle", mono: true }).children(step.node_id),
					),
				),
			),
			TableCell(h).children(
				Badge(h, { variant: OUTCOME_TONE[step.outcome], size: "sm" }).children(
					OUTCOME_LABEL[step.outcome],
				),
			),
			TableCell(h).children(Typography(h, { size: "xs", tone: "muted" }).children(stepTook(step))),
			WrappingTableCell(h).children(
				Typography(h, { size: "xs", tone: "muted" }).children(step.detail ?? ""),
			),
			TableCell(h).children(TimingBar(h, run, step)),
		)
}

const StepsPanel = (h: H, run: V2AlertFlowRun, flow: V2AlertFlow | null) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Steps",
			description: "Each node the run reached, the output it took and how long it held the run.",
		}),
		run.steps.length === 0
			? Typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 py-3" }).children(
					"No steps yet",
				)
			: Table(h, { variant: "bare", ariaLabel: "Run steps" }).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Step"]),
							TableHead(h, ["Outcome"]),
							TableHead(h, ["Took"]),
							TableHead(h, ["Detail"]),
							TableHead(h, ["Timing"]),
						),
					),
					TableBody(h).children(
						Arr.map(run.steps, (step, index) => StepRow(h, run, flow, step, index)),
					),
				),
	)

const RunFacts = (h: H, run: V2AlertFlowRun, flow: V2AlertFlow | null, timeZone: string) =>
	KeyValueList(h, { layout: "grid" }).children(
		KeyValue(h, { label: "Flow" }, [
			TextLink(h, { href: flowHref(run.flow_id) }).children(flow?.name ?? "Open the flow"),
		]),
		KeyValue(h, { label: "Version" }, [`v${run.version}`]),
		KeyValue(h, { label: "Mode" }, [run.mode !== "live" ? "Shadow, nothing was sent" : "Live"]),
		KeyValue(h, { label: "Group", mono: true }, [run.group_key === "" ? "all" : run.group_key]),
		KeyValue(h, { label: "Started" }, [Timestamp(h, { value: run.started_at, timeZone })]),
		KeyValue(h, { label: "Incident" }, [
			run.incident_id === null
				? Typography(h, { size: "xs", tone: "subtle" }).children("None opened")
				: TextLink(h, { href: incidentHref(run.incident_id) }).children("Open the incident"),
		]),
	)

const FlowFailedNotice = (h: H) =>
	Alert(h, { variant: "warn" }).children(
		AlertDescription(h).children(
			"Couldn't load this run's flow, so its steps show without their names and kinds.",
		),
		AlertAction(h).children(
			Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on("click", Msg.ClickedRetryFlow()),
		),
	)

const RunBody = (h: H, run: V2AlertFlowRun, state: RunFlowState, timeZone: string) => {
	const flow = flowOf(state)
	return [
		state._tag === "Failed" && FlowFailedNotice(h),
		RunFacts(h, run, flow, timeZone),
		StepsPanel(h, run, flow),
		Panel(h).children(
			PanelHeader(h, {
				title: "Context",
				description:
					"What branches and notifications read: trigger and signal values, gathered counts, the diagnosis.",
			}),
			VStack(h, { className: "p-4" }).children(JsonBlock(h, prettyJson(run.context))),
		),
	]
}

const NotFound = (h: H) =>
	DashboardPage(h, {}, [
		ResourceNotFound(h, {
			title: "This run is unavailable",
			description: "It may belong to a deleted flow, or to a different organization.",
			back: { href: flowsHref(), label: "View flows" },
		}),
	])

const Title = (h: H, flow: V2AlertFlow | null, run: V2AlertFlowRun | null) =>
	DetailTitle(h, {
		kind: ["Flow run"],
		title: [flow?.name ?? "Alert flow run"],
		adornment:
			run === null
				? []
				: [
						Badge(h, { variant: RUN_STATUS_BADGE[run.status], size: "sm" }).children(
							Str.replaceAll("_", " ")(run.status),
						),
					],
	})

/** The page's update, subscriptions and view; tests and the lab make it again over fixture layers. */
export const FlowRunPageNoDeps = FlowRunDef.make({
	init: ($) => $.set({}),
	update: {
		ClickedRetry: ($) => $.run(RefreshAlertFlows.make({})),
		ClickedRetryFlow: ($) => $.run(RefreshAlertFlows.make({})),
	},
	subscriptions: ($) => [reportBreadcrumbs(breadcrumbsOf(flowStateOf($.queries)))],
	view: (h) => {
		if (Option.isNone(runIdFromUrl(h.props.runId))) return NotFound(h)
		const failed = (failure: LoadFailure) =>
			failure.code === RUN_NOT_FOUND_CODE
				? NotFound(h)
				: DashboardPage(h, {}, [
						ErrorState(h, {
							failure,
							title: "Couldn't load this run",
							onRetry: Msg.ClickedRetry(),
						}),
					])
		const state = flowStateOf(h.queries)
		return AsyncResult.matchWithError(h.queries.run, {
			onInitial: () =>
				DashboardPage(h, { titleContent: Title(h, null, null), gap: "md" }, [
					Skeleton(h, { className: "h-64 w-full" }),
				]),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: ({ value: run }) =>
				DashboardPage(
					h,
					{ titleContent: Title(h, flowOf(state), run), gap: "md" },
					RunBody(h, run, state, h.props.context.timeZone),
				),
		})
	},
})

export const FlowRunPage = FlowRunPageNoDeps.pipe(
	Component.provide([
		RetrieveAlertFlowRun.layer,
		RetrieveAlertFlow.layer,
		RefreshAlertFlows.layer,
		...appRequestsLayer,
	]),
)
