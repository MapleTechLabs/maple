/**
 * PlanetScale's card view, as `view-planetscale`: the connection header with Reconnect, Edit data and
 * Disconnect, metrics health once live (Go live's checklist until then), webhook health, the feature
 * switches and the Edit data dialog.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type {
	V2PlanetScaleDatabaseList,
	V2PlanetScaleIntegration,
	V2PlanetScaleOrganizationList,
} from "@maple/domain/http/v2"
import { INTEGRATION_FEATURES } from "@maple/domain/integration-features"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Item, ItemActions, ItemContent, ItemMedia } from "@maple/views/kit/Item"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { Strip } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { shownSwitches } from "../model/feature-switches"
import { savedPlanetscaleFeatures } from "../../infra-integrations/model/planetscale/integration/planetscale"
import { derivePlanetScaleSetup } from "../../infra-integrations/model/planetscale/setup-steps"
import { providerBrand } from "../../../kit/providers"
import { AppRoute, hrefOf } from "../../../route/index"
import { IntegrationNotice } from "../../../kit/ConnectFlowParts"
import { ErrorDetail } from "../../../kit/ErrorDetail"
import { FeaturePanel, type FeatureRow } from "../../../kit/FeatureList"
import { IntegrationIconPlate } from "../../../kit/IntegrationEmpty"
import { LiveChecklist } from "../../../kit/LiveChecklist"
import { GatedControl } from "../../../kit/GatedControl"
import { SectionHeading } from "../../../kit/SectionHeading"
import { StatusBadge } from "../../../kit/StatusBadge"
import { DisconnectDialog, IntegrationStatusCard } from "../detail/IntegrationCard"
import { disconnectStateOf, manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import { PlanetscaleCardMessage as Msg, type PlanetscaleCardModel } from "./planetscale-model"
import { inventoryCountsOf, isWatchExpired, MetricsHealth } from "./planetscale-parts"
import { PickerDialog } from "./planetscale-picker"

type H = Html.H<Msg>
type Content = View.Content<Msg>

const BRAND = providerBrand("planetscale")

export type PlanetscaleViewInputs = Readonly<{
	props: ProviderCardProps
	model: PlanetscaleCardModel
	/** The card's clock: its own once the watch read one, else the page's. */
	nowMs: number
	status: Keyed<V2PlanetScaleIntegration, LoadFailure>
	databases: V2PlanetScaleDatabaseList | null
	organizations: Keyed<V2PlanetScaleOrganizationList, LoadFailure>
}>

const ReconnectButton = (h: H, props: ProviderCardProps) =>
	Button(
		h,
		{
			size: "sm",
			variant: "outline",
			isDisabled: props.isStarting || props.disconnect.isPending,
			isLoading: props.isStarting,
		},
		["Reconnect"],
	).on("click", Msg.ClickedConnect())

const Header = (
	h: H,
	badge: Content,
	line: ReadonlyArray<Content | string>,
	actions: ReadonlyArray<Content>,
) =>
	Item(h, { className: "items-start gap-3 rounded-none p-4" }).children(
		ItemMedia(h).children(IntegrationIconPlate(h, BRAND)),
		ItemContent(h, "gap-0").children(
			SectionHeading(h, { title: "PlanetScale", badge, as: "h3" }),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-1" }).children(...line),
		),
		...actions,
	)

type Webhooks = NonNullable<V2PlanetScaleIntegration["webhooks"]>

const WEBHOOK_EVENTS_LINE =
	"Out-of-memory restarts, storage thresholds, anomalies, and deploy requests arrive as they happen."

const webhookLine = (webhooks: Webhooks): string => {
	switch (webhooks.state) {
		case "active":
			return `Registered on ${webhooks.databases === 1 ? "your database" : `all ${webhooks.databases} databases`}. ${WEBHOOK_EVENTS_LINE}`
		case "pending":
			return webhooks.databases === 0
				? "Maple registers a webhook on each database once the inventory loads."
				: `Registering on your databases: ${webhooks.registered_databases} of ${webhooks.databases} so far.`
		case "failing":
			return `Registered on ${webhooks.registered_databases} of ${webhooks.databases} databases. The last attempt failed:`
		case "needs_reauthorization":
			return "Webhooks add out-of-memory, storage, anomaly and branch events. They need write access, which Maple doesn't ask for. Metrics and deploy requests arrive without them."
	}
}

/** Maple registers the webhooks itself, so this only reports. */
const WebhookStatus = (h: H, webhooks: Webhooks) =>
	Panel(h).children(
		Item(h, { className: "items-start gap-3 rounded-none p-4" }).children(
			ItemContent(h, "gap-0").children(
				HStack(h, { gap: "2" }).children(
					SectionHeading(h, { title: "Webhooks", as: "h3" }),
					webhooks.state === "active"
						? StatusBadge(h, "active")
						: webhooks.state === "pending"
							? StatusBadge(h, "registering")
							: webhooks.state === "needs_reauthorization"
								? Badge(h, { variant: "secondary" }).children("Optional")
								: StatusBadge(h, "needs-attention"),
				),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-1" }).children(
					webhookLine(webhooks),
				),
				webhooks.state === "failing" &&
					webhooks.last_error !== null &&
					ErrorDetail(h, webhooks.last_error),
			),
		),
	)

/** The first-metrics watch ran out; "Check again" restarts it. */
const WatchExpired = (h: H) =>
	VStack(h, { gap: "2", align: "start", className: "mt-3" }).children(
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Still no metrics after 30 minutes, so this stopped checking on its own.",
		),
		Button(h, { size: "sm", variant: "outline" }, ["Check again"]).on("click", Msg.ClickedCheckAgain()),
	)

const featureRows = (
	model: PlanetscaleCardModel,
	status: V2PlanetScaleIntegration,
): ReadonlyArray<FeatureRow<Msg>> => {
	const shown = shownSwitches(model.features, savedPlanetscaleFeatures(status))
	return Arr.map(INTEGRATION_FEATURES.planetscale, (spec) => {
		const flag = `${spec.id}Enabled` as const
		return {
			spec,
			isChecked: shown[flag],
			isDisabled: model.features.isSaving,
			onToggle: Msg.ToggledFeature({ flag }),
		}
	})
}

const Connected = (h: H, inputs: PlanetscaleViewInputs, status: V2PlanetScaleIntegration) => {
	const { props, model, nowMs } = inputs
	const setup = derivePlanetScaleSetup(status, nowMs, inventoryCountsOf(inputs.databases))
	const busy = props.isStarting || props.disconnect.isPending
	const organization = Typography(h, { tone: "foreground", weight: "medium" }).children(
		status.organization ?? "",
	)
	const webhooks = status.webhooks ?? null
	const isLive = setup.live === "healthy"
	return VStack(h, { gap: "4" }).children(
		Panel(h).children(
			Header(
				h,
				isLive
					? StatusBadge(h, "connected")
					: setup.live === "attention"
						? Badge(h, { variant: "warn" }).children("Needs attention")
						: Badge(h, { variant: "secondary" }).children("Starting"),
				isLive && setup.health !== "off"
					? ["Streaming branch metrics from", " ", organization]
					: ["Connected to", " ", organization],
				[
					ItemActions(h, "shrink-0 gap-1.5").children(
						setup.accessBlocked && ReconnectButton(h, props),
						GatedControl(h, props, "integrations:manage", (isDisabled) => {
							const button = Button(
								h,
								{ size: "sm", variant: "outline", isDisabled: isDisabled || busy },
								["Edit data"],
							)
							return isDisabled ? button : button.on("click", Msg.ClickedEditData())
						}),
						Button(
							h,
							{
								size: "sm",
								variant: "outline",
								isDisabled: busy,
								isLoading: props.disconnect.isPending,
							},
							["Disconnect"],
						).on("click", Msg.ClickedDisconnect()),
						DisconnectDialog(
							h,
							"planetscale",
							disconnectStateOf<Msg>(props, {
								onClose: Msg.ClosedDisconnect(),
								onConfirm: Msg.ConfirmedDisconnect(),
							}),
						),
					),
				],
			),
			// Anything but live prints this in its checklist.
			isLive &&
				status.last_inventory_error !== null &&
				Strip(h, { kind: "block" }).children(
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"The database and branch list stopped refreshing. The last attempt failed:",
					),
					ErrorDetail(h, status.last_inventory_error),
				),
			isLive
				? MetricsHealth(h, { nowMs, timeZone: props.timeZone, status })
				: Strip(h, { kind: "block" }).children(
						LiveChecklist(h, { title: "Checking the connection", rows: setup.checks }),
						isWatchExpired(model, nowMs) && WatchExpired(h),
					),
		),
		// With events off Maple has removed its webhooks, so their health says nothing.
		webhooks !== null && status.events_enabled !== false && WebhookStatus(h, webhooks),
		FeaturePanel(h, {
			idPrefix: "planetscale-feature",
			rows: featureRows(model, status),
			error: model.features.error,
			lockReason: manageLockOf(props),
		}),
		PickerDialog(h, {
			model,
			organizations: inputs.organizations,
			databases: inputs.databases,
		}),
	)
}

/** A source page whose connection was removed: the way back is the connect flow. */
const Reconnect = (h: H, text: string) =>
	IntegrationNotice(h, {
		message: text,
		action: LinkButton(
			h,
			{ size: "sm", href: hrefOf(AppRoute.SourcesNew({ search: { integration: "planetscale" } })) },
			["Reconnect"],
		),
	})

export const planetscaleCardView = (h: H, inputs: PlanetscaleViewInputs) =>
	IntegrationStatusCard(h, inputs.status, {
		failureTitle: "Couldn't load the PlanetScale connection status",
		onRetry: Msg.ClickedRetry(),
		render: (status) =>
			status.connected
				? Connected(h, inputs, status)
				: Reconnect(
						h,
						status.pending_org_selection
							? "PlanetScale is authorized, but no organization is picked yet."
							: "PlanetScale is not connected.",
					),
		loading: () => SkeletonBlock(h, { height: "40" }),
		stale: "failure",
	})
