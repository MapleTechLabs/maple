// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Cloudflare's card as `view-cloudflare` and `view-cloudflare-connected`: the status read's states,
 * the way back for a removed grant, and the connected board (accounts, stats, zones, Workers,
 * feature switches, "Manage zones").
 */
import type { Html } from "@effect/ui/html"
import type { CloudflareIntegrationStatus, CloudflareUsageResponse } from "@maple/domain/http"
import { INTEGRATION_FEATURES } from "@maple/domain/integration-features"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import {
	connectedAccountsOf,
	workerEntryOf,
	workerServicesOf,
	zoneEntriesOf,
} from "../../../../page/infra-integrations/cloudflare/integration/cloudflare-derive"
import { savedCloudflareFeatures } from "../../../../page/infra-integrations/cloudflare/integration/update-cloudflare"
import { ingestPhaseOf } from "../../../../page/infra-integrations/cloudflare/ingest"
import { shownSwitches } from "../../../../page/integrations/feature-switches"
import { AppRoute, hrefOf } from "../../../../route/index"
import { IntegrationNotice } from "../../../kit/ConnectFlowParts"
import { type FeatureRow, FeaturePanel } from "../../../kit/FeatureList"
import { IntegrationStatusCard } from "../detail/IntegrationCard"
import { manageLockOf, type ProviderCardProps } from "../detail/provider-card"
import { type BoardInputs, WorkersCard, ZoneBoard } from "./cloudflare-board"
import { type CloudflareCardModel, CloudflareCardMessage as Msg } from "./cloudflare-model"
import { AccountBanner, AccountsStrip, IngestBanner, StatCards } from "./cloudflare-parts"
import { ZonesDialog } from "./cloudflare-zones"

type H = Html.H<Msg>

export type CloudflareViewInputs = Readonly<{
	props: ProviderCardProps
	model: CloudflareCardModel
	nowMs: number
	status: Keyed<CloudflareIntegrationStatus, LoadFailure>
	usage: Keyed<CloudflareUsageResponse, LoadFailure>
	hasCharts: boolean
}>

/** A source page whose grant was removed: the way back is the connect flow. */
const Reconnect = (h: H) =>
	IntegrationNotice(h, {
		message: "Cloudflare is not connected.",
		action: LinkButton(
			h,
			{ size: "sm", href: hrefOf(AppRoute.SourcesNew({ search: { integration: "cloudflare" } })) },
			["Reconnect"],
		),
	})

export const featureRows = (
	model: CloudflareCardModel,
	status: CloudflareIntegrationStatus,
): ReadonlyArray<FeatureRow<Msg>> => {
	const state = model.features
	const shown = shownSwitches(state, savedCloudflareFeatures(status))
	return Arr.map(INTEGRATION_FEATURES.cloudflare, (spec) => {
		const flag = `${spec.id}Enabled` as const
		return {
			spec,
			isChecked: shown[flag],
			isDisabled: state.isSaving,
			onToggle: Msg.ToggledFeature({ flag }),
		}
	})
}

/** Usage that has answered (a re-read keeps it); null while loading or failed. */
const usageOf = (usage: CloudflareViewInputs["usage"]) =>
	AsyncData.isSuccess(usage.data) || AsyncData.isRefreshing(usage.data) ? usage.data.data : null

const Connected = (h: H, inputs: CloudflareViewInputs, status: CloudflareIntegrationStatus) => {
	const { model, props } = inputs
	const usage = usageOf(inputs.usage)
	const usageFailed = AsyncData.isFailure(inputs.usage.data) || AsyncData.isStale(inputs.usage.data)
	const phase = ingestPhaseOf(status, usage, inputs.nowMs)
	const banner = AccountBanner(h, status, props.isStarting)
	const zones = zoneEntriesOf(status, usage)
	const workerServices = workerServicesOf(usage)
	const hasWorkers = status.workers !== null ? true : workerServices.length > 0
	const hasReadout = status.zones.length > 0 || hasWorkers || (usage !== null && usage.services.length > 0)
	const phaseBanner = banner === null && phase !== null ? IngestBanner(h, phase) : null
	const board: BoardInputs = {
		model,
		grants: props.grants,
		hasCharts: inputs.hasCharts,
		clock: { nowMs: inputs.nowMs, timeZone: props.timeZone },
	}
	const readout = hasReadout
		? [
				usageFailed ? null : StatCards(h, usage),
				zones.length === 0 && banner !== null ? banner : null,
				VStack(h, { gap: "4", className: "lg:flex-row lg:items-start" }).children(
					zones.length > 0
						? ZoneBoard(h, board, {
								zones,
								usageLoaded: usage !== null,
								banner,
								className: "min-w-0 flex-1",
							})
						: null,
					hasWorkers
						? WorkersCard(h, board, {
								entry: workerEntryOf(status, usage),
								services: workerServices,
								usageLoaded: usage !== null,
							})
						: null,
				),
			]
		: [
				banner,
				banner !== null || phase === null
					? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
							"Your zones and Workers will appear here once collection starts.",
						)
					: null,
			]
	return VStack(h, { gap: "4" }).children(
		AccountsStrip(h, connectedAccountsOf(status)),
		phaseBanner,
		...readout,
		FeaturePanel(h, {
			idPrefix: "cloudflare-feature",
			rows: featureRows(model, status),
			error: model.features.error,
			lockReason: manageLockOf(props),
		}),
		ZonesDialog(h, model),
	)
}

export const cloudflareCardView = (h: H, inputs: CloudflareViewInputs) =>
	IntegrationStatusCard(h, inputs.status, {
		failureTitle: "Couldn't load the Cloudflare integration",
		render: (status) => (status.connected ? Connected(h, inputs, status) : Reconnect(h)),
		onRetry: Msg.ClickedRetry(),
		loading: () => SkeletonBlock(h, { height: "40" }),
		stale: "failure",
	})
