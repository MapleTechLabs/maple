// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** AWS's Choose data and Go live steps and the flow's step switch (Effect UI), as `view-flow-aws`. */
import type { Html } from "@effect/ui/html"
import type { V2AwsConnection, V2AwsIngest } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type * as AsyncData from "@maple/views/data/async-data"
import {
	isSavingMetricsOf,
	isSelectionSaved,
	metricsErrorOf,
	selectionOf,
} from "../../../../page/infra-integrations/aws/integration/aws"
import { NAMESPACE_LABEL } from "../../../../page/infra-integrations/aws/integration/view-aws-choose"
import { awsStreamOf } from "../../../../page/integrations/derive"
import { FlowColumns, FlowRail, FoundChips, StatusRow, StepCard } from "../../../kit/ConnectFlow"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { FlowStage } from "../../sources/connect/flow"
import { DataPicker } from "./aws-features"
import { awsFlowConnection } from "./aws-flow"
import { at, type AwsFlowInputs, ConnectStep, docs } from "./aws-flow-connect"
import { AwsCardMessage as Msg } from "./aws-model"
import { IngestPanel, roleName, SMALL } from "./aws-steps"
import { MethodSelect, SetupBody } from "./aws-view"

type H = Html.H<Msg>

export type AwsFlowViewInputs = AwsFlowInputs &
	Readonly<{
		stage: FlowStage
		ingestOf: (connection: V2AwsConnection) => AsyncData.AsyncData<V2AwsIngest, LoadFailure> | null
	}>

const SelectionRail = (h: H, inputs: AwsFlowInputs, connection: V2AwsConnection) => {
	const selection = selectionOf(connection, inputs.model.metrics)
	return FlowRail(h, {
		eyebrow: "Your selection",
		items: [
			{
				icon: "GlobeIcon",
				title: countLabel(selection.regions.length, "region"),
				detail: selection.regions.length === 0 ? "None picked" : Arr.join(selection.regions, ", "),
			},
			{
				icon: "LayersIcon",
				title: countLabel(selection.namespaces.length, "service"),
				detail:
					selection.namespaces.length === 0
						? "None picked"
						: Arr.join(
								Arr.map(selection.namespaces, (namespace) => NAMESPACE_LABEL[namespace]),
								", ",
							),
			},
			{
				icon: "ChartLineIcon",
				title: "Streamed metrics",
				detail: "Go live gives you a script that deploys the metric stream in each region",
			},
		],
		trust: "Maple saves the stream on Go live. Leaving after that is safe.",
		docs: docs("What each service sends"),
	})
}

const NotConnectedYet = (h: H) =>
	FlowColumns(
		h,
		[StatusRow(h, { tone: "idle", text: "Connect the account first: go back to Connect." })],
		null,
	)

/** The verified connection the flow works on, or null before the role answers. */
const verifiedOf = (inputs: AwsFlowInputs) => {
	const flow = awsFlowConnection(inputs.model, inputs.status)
	return flow._tag !== "found" || flow.connection.verified_at === null ? null : flow.connection
}

const ChooseStep = (h: H, inputs: AwsFlowInputs) => {
	const connection = verifiedOf(inputs)
	if (connection === null) return NotConnectedYet(h)
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "SlidersIcon", title: "Choose data" }, [
				h.p
					.class(SMALL)
					.children(
						`What account ${connection.account_id} streams to Maple. You can change it later with Edit data.`,
					),
				...DataPicker(h, connection, selectionOf(connection, inputs.model.metrics)),
			]),
		],
		SelectionRail(h, inputs, connection),
	)
}

const StreamRail = (h: H) =>
	FlowRail(h, {
		eyebrow: "Per region, this stack creates",
		items: [
			{
				icon: "ChartLineIcon",
				title: "CloudWatch metric stream",
				detail: "Only the services you chose",
			},
			{
				icon: "PaperPlaneIcon",
				title: "Firehose delivery stream",
				detail: "Posts batches to Maple's ingest over HTTPS",
			},
			{
				icon: "DatabaseIcon",
				title: "S3 bucket for failed batches",
				detail: "Usually empty. Removed with the stack",
			},
		],
		timeNote: "First metrics 2 to 3 minutes after the deploy",
		docs: docs("Metric stream docs"),
	})

/** Go live's deploy card: save the picked stream, then run the script that deploys it. */
const DeployCard = (h: H, inputs: AwsFlowInputs, connection: V2AwsConnection) => {
	const { model } = inputs
	const selection = selectionOf(connection, model.metrics)
	const regions = Arr.join(selection.regions, ", ")
	if (!isSelectionSaved(connection, selection)) {
		const error = metricsErrorOf(model.metrics, connection.id)
		return StepCard(h, { icon: "LayersIcon", title: "Deploy the metric stream" }, [
			h.p
				.class(SMALL)
				.children(
					`One stack per region: a CloudWatch metric stream and a Firehose that posts to Maple. Prefilled with ${regions}.`,
				),
			error !== null &&
				Typography(h, { size: "xs", tone: "destructive", as: "p" })
					.attr("role", "alert")
					.children(error),
			Button(h, { className: "w-fit", isLoading: isSavingMetricsOf(model.metrics, connection.id) }, [
				"Get the stream script",
			]).on("click", Msg.SubmittedMetrics({ id: connection.id })),
		])
	}
	const isOpen = model.setupId === connection.id
	return StepCard(h, { icon: "LayersIcon", title: "Deploy the metric stream" }, [
		HStack(h, { gap: "2", align: "center", justify: "between", wrap: true }).children(
			h.p.class(SMALL).children(`Prefilled with ${regions}.`),
			MethodSelect(h, model, "stream"),
		),
		...(isOpen
			? SetupBody(h, model, connection, inputs.setup, "stream")
			: [
					Button(h, { size: "sm", className: "w-fit" }, ["Show the stream script"]).on(
						"click",
						Msg.ClickedSetup({ id: connection.id }),
					),
				]),
	])
}

const firstDeliveryOf = (h: H, connection: V2AwsConnection, inputs: AwsFlowInputs): CheckRow<Msg> => {
	const stream = awsStreamOf(connection, inputs.clock.nowMs)
	const since = (value: number, prefix: string) => RelativeTime(h, { value, ...inputs.clock, prefix })
	switch (stream._tag) {
		case "off":
			return { state: "waiting", title: "First delivery" }
		case "waiting":
			return {
				state: "working",
				title: "First delivery",
				detail: "Waiting. Arrives 2 to 3 minutes after each region's stack deploys.",
			}
		case "undelivered":
			return {
				state: "failed",
				title: "No metrics arriving",
				detail: h.span.children(
					"Nothing has arrived since the stream was set up ",
					since(stream.since, ""),
					". Run the script again: it deploys the stream in each region.",
				),
			}
		case "refused":
			return { state: "failed", title: "Metrics refused", detail: stream.error }
		case "silent":
			return {
				state: "failed",
				title: "Metrics stopped",
				detail: "CloudWatch stopped sending: check that each region's stack still exists, or run the script again.",
				meta: since(stream.receivedAt, "last"),
			}
		case "delivering":
			return { state: "done", title: "Receiving metrics", meta: since(stream.receivedAt, "latest") }
	}
}

const liveRows = (h: H, inputs: AwsFlowInputs, connection: V2AwsConnection): ReadonlyArray<CheckRow<Msg>> => {
	const stream = awsStreamOf(connection, inputs.clock.nowMs)
	const regions = connection.metric_stream?.regions ?? []
	const isSaved = isSelectionSaved(connection, selectionOf(connection, inputs.model.metrics))
	const hasDelivered =
		stream._tag === "delivering" ||
		stream._tag === "silent" ||
		(stream._tag === "refused" && stream.receivedAt !== null)
	return [
		connection.setup_outdated
			? {
					state: "failed",
					title: "Stack out of date",
					detail: "The deployed stack is older than this connection's setup. Run the script again.",
				}
			: {
					state: "done",
					title: "Role stack applied",
					detail: "In us-east-1. IAM is global, so this covers every region",
				},
		connection.last_check_error !== null
			? { state: "failed", title: "Role refused", detail: connection.last_check_error }
			: {
					state: "done",
					title: "Role assumed",
					detail: `${roleName(connection)} through OIDC`,
					meta: at(h, inputs.clock, connection.last_checked_at, "checked"),
				},
		connection.metric_stream === null || !isSaved
			? { state: "waiting", title: "Metric stream", detail: "Get the stream script above to save it." }
			: {
					state: hasDelivered ? "done" : "working",
					title: `Metric stream in ${countLabel(regions.length, "region")}`,
					detail: hasDelivered
						? null
						: "Waiting for the stack in each region. Run the script above.",
					extra: FoundChips(
						h,
						Arr.map(regions, (region) => ({ label: region })),
					),
				},
		firstDeliveryOf(h, connection, inputs),
	]
}

const LiveStep = (h: H, inputs: AwsFlowViewInputs) => {
	const connection = verifiedOf(inputs)
	if (connection === null) return NotConnectedYet(h)
	const isDelivering = awsStreamOf(connection, inputs.clock.nowMs)._tag === "delivering"
	// A delivering stream still needs the script again when the pick changed since it was saved.
	const needsDeploy =
		!isDelivering || !isSelectionSaved(connection, selectionOf(connection, inputs.model.metrics))
	return FlowColumns(
		h,
		[
			needsDeploy && DeployCard(h, inputs, connection),
			LiveChecklist(h, {
				saved: `Saved as AWS ${connection.account_id}. Safe to leave; Maple keeps checking.`,
				rows: liveRows(h, inputs, connection),
			}),
			IngestPanel(h, connection, inputs.ingestOf(connection), inputs.clock, Msg.ClickedRetry()),
		],
		StreamRail(h),
	)
}

export const AwsFlowView = (h: H, inputs: AwsFlowViewInputs) =>
	inputs.stage === "connect"
		? ConnectStep(h, inputs)
		: inputs.stage === "choose"
			? ChooseStep(h, inputs)
			: LiveStep(h, inputs)
