// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud's card view, as `view-gcp`: removed connections still holding resources, the usage
 * band, the connections worst first, and the removal dialogs and configure wizard beside them.
 */
import { CLEANUP_PANEL, SMALL } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector, V2GcpIntegration, V2GcpSetupScripts } from "@maple/domain/http/v2"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Array as Arr, Option, Order } from "effect"
import { GCP_STATE_ORDER, gcpConnectionState } from "../../../../page/infra-integrations/gcp/connector-state"
import { AppRoute, hrefOf } from "../../../../route"
import { IntegrationNotice } from "../../../kit/ConnectFlowParts"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { SectionHeading } from "../../../kit/SectionHeading"
import { IntegrationStatusCard } from "../detail/IntegrationCard"
import type { ProviderCardProps } from "../detail/provider-card"
import { type BandReads, GcpUsageBand } from "./gcp-band"
import { GcpConfigureDialogs } from "./gcp-configure-view"
import { GcpConnection } from "./gcp-connection"
import { GcpDisconnectDialog, GcpDismissDialog } from "./gcp-dialogs"
import { CopyScriptButton, OpenCloudShellButton } from "./gcp-parts"
import { type GcpCardModel, GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

export type GcpViewInputs = Readonly<{
	props: ProviderCardProps
	model: GcpCardModel
	status: Keyed<V2GcpIntegration, LoadFailure>
	band: BandReads
	disconnectScripts: Keyed<V2GcpSetupScripts, LoadFailure>
	configureScripts: Keyed<V2GcpSetupScripts, LoadFailure>
	nowMs: number
	canManage: boolean
}>

const FLOW_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "gcp" } }))

/** A removed connection whose cleanup script was never seen to run. */
const CleanupPanels = (h: H, model: GcpCardModel) =>
	Arr.map(model.removed, (entry) =>
		Panel(h, { tone: "warn", edge: "warn", className: CLEANUP_PANEL }).children(
			h.div.children(
				Heading(h, { level: 3, variant: "section" }).children(
					entry.label,
					" ",
					entry.reported ? "disconnected, may not be cleaned up" : "disconnected",
				),
				h.p
					.class(SMALL)
					.children(
						entry.reported
							? "Google Cloud may still hold Maple's resources, billed by Google. Run the cleanup script, or remove them with Terraform, Alchemy or in the console, then dismiss this."
							: "If any of it was set up, Google bills for it until it is removed. The cleanup script removes it, however it was made.",
					),
			),
			HStack(h, { gap: "2", wrap: true }).children(
				OpenCloudShellButton(h, entry.hostProjectId),
				CopyScriptButton(h, `removed-${entry.id}`, entry.cleanupScript, "cleanup script"),
				Button(h, { size: "sm", variant: "outline" }, ["Dismiss"]).on(
					"click",
					Msg.ClickedDismissCleanup({ id: entry.id }),
				),
			),
		),
	)

const Dialogs = (h: H, inputs: GcpViewInputs, connectors: ReadonlyArray<V2GcpConnector>) => {
	const { model, props } = inputs
	const clock = { nowMs: inputs.nowMs, timeZone: props.timeZone }
	const disconnecting = Option.getOrUndefined(
		Arr.findFirst(connectors, (entry) => entry.id === model.disconnect?.id),
	)
	return [
		disconnecting !== undefined &&
			GcpDisconnectDialog(h, disconnecting, model.disconnect, inputs.disconnectScripts, clock),
		GcpDismissDialog(h, model.dismissingId !== null),
		...GcpConfigureDialogs(h, model.configure, {
			connectors,
			metricsAvailable:
				inputs.status.data._tag === "Success" ? inputs.status.data.data.metrics_available : false,
			scripts: inputs.configureScripts,
			...clock,
		}),
	]
}

const ByStatus = (h: H, inputs: GcpViewInputs, status: V2GcpIntegration) => {
	// A Google Cloud source stands for one connector: its Connection tab shows only that one.
	const focusId = inputs.props.focusId ?? null
	const connectors =
		focusId === null ? status.connectors : Arr.filter(status.connectors, (entry) => entry.id === focusId)
	const dialogs = Dialogs(h, inputs, status.connectors)
	if (connectors.length === 0)
		return VStack(h, { gap: "4" }).children(
			...CleanupPanels(h, inputs.model),
			IntegrationNotice(h, {
				message:
					focusId === null
						? "Google Cloud is not connected."
						: "This Google Cloud connection no longer exists.",
				action: LinkButton(h, { size: "sm", href: FLOW_HREF }, ["Reconnect"]),
			}),
			...dialogs,
		)
	const ordered = Arr.sort(
		connectors,
		Order.mapInput(Order.Number, (connector: V2GcpConnector) =>
			GCP_STATE_ORDER.indexOf(gcpConnectionState(connector, inputs.nowMs)),
		),
	)
	const band = GcpUsageBand(h, connectors, inputs.band, inputs.model.workloadFilter)
	const connection = {
		nowMs: inputs.nowMs,
		timeZone: inputs.props.timeZone,
		canManage: inputs.canManage,
		metricsAvailable: status.metrics_available,
	}
	return VStack(h, { gap: "4" }).children(
		...CleanupPanels(h, inputs.model),
		band,
		VStack(h, { gap: "3", shrink: true, as: "section", className: "font-display" }).children(
			SectionHeading(h, {
				title: focusId === null ? "Connections" : "Connection",
				count: connectors.length > 1 ? String(connectors.length) : undefined,
				// Intended: locked with the denial for a viewer who may not manage (Foldkit had no grants).
				actions:
					focusId === null
						? GatedLinkButton(
								h,
								inputs.props,
								"integrations:manage",
								{ size: "sm", variant: "outline", href: FLOW_HREF },
								["Add another account"],
							)
						: undefined,
			}),
			...Arr.map(ordered, (connector) => GcpConnection(h, connector, connection)),
		),
		...dialogs,
	)
}

/** The card under one `display: contents` root. */
export const gcpCardView = (h: H, inputs: GcpViewInputs) =>
	h.div.class("contents").children(
		IntegrationStatusCard(h, inputs.status, {
			failureTitle: "Couldn't load the Google Cloud integration",
			onRetry: Msg.ClickedRetry(),
			render: (status) => ByStatus(h, inputs, status),
			loading: () => SkeletonBlock(h, { height: "40" }),
		}),
	)
