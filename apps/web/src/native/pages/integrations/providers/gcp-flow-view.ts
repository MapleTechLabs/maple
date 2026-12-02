// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Google Cloud's Go live step (the setup and a checklist that ticks as Google Cloud reports) and the step switch. */
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector, V2GcpSetupScripts } from "@maple/domain/http/v2"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Skeleton } from "@maple/views/kit/Skeleton"
import {
	gcpLogState,
	gcpMetricsState,
	gcpScriptNeeded,
	gcpSetupRunning,
} from "../../../../page/infra-integrations/gcp/connector-state"
import { gcpInfraHref, gcpLogsHref } from "../../../../page/infra-integrations/gcp/integration/update-gcp"
import { connectionTabItem, FlowColumns, FlowRail, StepCard } from "../../../kit/ConnectFlow"
import { type CheckRow, LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { FlowStage, LiveHealth } from "../../sources/connect/flow"
import { MethodSetup } from "./gcp-configure-method"
import { ScriptSection } from "./gcp-configure-run"
import { setupState } from "./gcp-configure-view"
import { ChooseStep, ConnectStep } from "./gcp-flow-steps"
import type { GcpConfigure, GcpCardMessage as Msg, GcpDraft } from "./gcp-model"

type H = Html.H<Msg>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** The setup and the confirmation, as the checklist's first row. */
const setupRow = (
	h: H,
	configure: GcpConfigure,
	connector: V2GcpConnector,
	clock: Clock,
	overdue: boolean,
): CheckRow<Msg> => {
	const byScript = configure.method === "script"
	const title = byScript ? "Script run" : "Setup applied in Google Cloud"
	const running = gcpSetupRunning(connector, clock.nowMs)
	if (gcpScriptNeeded(connector, clock.nowMs) === null && !running)
		return {
			state: "done",
			title,
			meta:
				connector.setup_reported_at === null
					? null
					: RelativeTime(h, { value: connector.setup_reported_at, ...clock }),
		}
	if (running) return { state: "working", title, detail: "The script is reporting back" }
	if (overdue)
		return {
			state: "failed",
			title,
			detail: "No report from the script yet. If it stopped with an error, fix what it names and run it again; it continues where it stopped.",
		}
	return {
		state: "waiting",
		title,
		detail: byScript
			? "Waiting for the script to report back"
			: "Confirmed by the first log or metrics read",
	}
}

const logsRow = (h: H, connector: V2GcpConnector, clock: Clock): ReadonlyArray<CheckRow<Msg>> => {
	const log = gcpLogState(connector, clock.nowMs)
	const title = "Logs arrive"
	switch (log.kind) {
		case "off":
			return []
		case "receiving":
		case "idle":
			return [
				{
					state: "done",
					title,
					meta: RelativeTime(h, { value: log.lastLogReceivedAt, ...clock, prefix: "last entry" }),
				},
			]
		case "failing":
			return [{ state: "failed", title, detail: log.error }]
		case "waiting":
			return [{ state: "working", title, detail: "First entries within about 10 minutes" }]
		case "setup-pending":
		case "setup-running":
			return [{ state: "waiting", title, detail: "After the setup" }]
	}
}

const metricsRow = (h: H, connector: V2GcpConnector, clock: Clock): ReadonlyArray<CheckRow<Msg>> => {
	const metrics = gcpMetricsState(connector, clock.nowMs)
	const title = "Metrics arrive"
	switch (metrics.kind) {
		case "off":
			return []
		case "receiving":
			return [
				{
					state: "done",
					title,
					meta: RelativeTime(h, {
						value: metrics.lastMetricsReceivedAt,
						...clock,
						prefix: "last read",
					}),
				},
			]
		case "failing":
		case "incomplete":
			return [{ state: "failed", title, detail: metrics.error }]
		case "stalled":
			return [{ state: "failed", title, detail: "No read for half an hour" }]
		case "waiting":
			return [{ state: "working", title, detail: "First read within about 10 minutes" }]
		case "setup-pending":
		case "setup-running":
			return [{ state: "waiting", title, detail: "After the setup" }]
	}
}

const ShowsUpRail = (h: H, connector: V2GcpConnector | null) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ServerIcon",
				title: "Infrastructure, Google Cloud",
				detail: "Workloads, databases and resources",
			},
			{ icon: "UnorderedListIcon", title: "Logs", detail: "Each entry carries this connection's id" },
			connectionTabItem("Edit data, Reconnect, Disconnect"),
		],
		trust: "Nothing outside the setup's list. Disconnect gives you the matching cleanup script.",
		docs:
			connector === null
				? null
				: connector.logs_enabled
					? { label: "View logs", href: gcpLogsHref(connector) }
					: { label: "View infrastructure", href: gcpInfraHref(connector) },
	})

export type GcpFlowViewInputs = Readonly<{
	stage: FlowStage
	draft: GcpDraft | null
	configure: GcpConfigure | null
	connector: V2GcpConnector | null
	connectors: ReadonlyArray<V2GcpConnector>
	metricsAvailable: boolean
	scripts: Keyed<V2GcpSetupScripts, LoadFailure>
	/** The flow's Go live health, as its spec answers it. */
	live: LiveHealth
	nowMs: number
	timeZone: string
}>

const LiveStep = (h: H, inputs: GcpFlowViewInputs, configure: GcpConfigure) => {
	const { connector } = inputs
	const clock = { nowMs: inputs.nowMs, timeZone: inputs.timeZone }
	if (connector === null)
		return FlowColumns(
			h,
			[LiveChecklist(h, { rows: [{ state: "waiting", title: "Waiting for the connection" }] })],
			ShowsUpRail(h, null),
		)
	const confirmed =
		gcpScriptNeeded(connector, inputs.nowMs) === null && !gcpSetupRunning(connector, inputs.nowMs)
	// Attention with the setup not confirmed is the script's silence: the setup row names it.
	const overdue = inputs.live === "attention" && !confirmed
	const state = setupState(inputs.scripts)
	return FlowColumns(
		h,
		[
			!confirmed &&
				StepCard(
					h,
					{ icon: "SquareTerminalIcon", title: "Apply the setup in Google Cloud" },
					configure.method === "script"
						? [
								ScriptSection(h, configure, connector, {
									script: state.setup?.setup_script ?? null,
									failure: state.failure,
								}),
							]
						: MethodSetup(h, configure, connector, state),
				),
			LiveChecklist(h, {
				saved: "Saved as a source. Close this tab any time; the checklist continues on the source page.",
				title: inputs.live === "healthy" ? "Google Cloud is live" : "Going live",
				meta: "Updates on its own",
				rows: [
					setupRow(h, configure, connector, clock, overdue),
					...logsRow(h, connector, clock),
					...metricsRow(h, connector, clock),
				],
			}),
		],
		ShowsUpRail(h, connector),
	)
}

export const GcpFlowView = (h: H, inputs: GcpFlowViewInputs) => {
	const { draft, configure } = inputs
	if (draft === null || configure === null)
		return FlowColumns(h, [Skeleton(h, { className: "h-60 w-full rounded-lg" })], null)
	const step = { ...inputs, draft, configure }
	return inputs.stage === "live"
		? LiveStep(h, inputs, configure)
		: inputs.stage === "choose"
			? ChooseStep(h, step)
			: ConnectStep(h, step)
}
