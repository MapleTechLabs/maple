// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The PlanetScale pages' notices (Effect UI), as `planetscale/notices`: metrics stopped, access
 * revoked, a stale or failing inventory, the never-collected setup card, and the connect on-ramp.
 */
import type { Html } from "@effect/ui/html"
import type { V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Array as Arr } from "effect"
import {
	type LiveCheck,
	metricsAuthOf,
	metricsLastError,
} from "../../../../page/infra-integrations/planetscale/setup-steps"
import { providerBrand } from "../../../../page/kit/providers"
import { AppRoute, hrefOf } from "../../../../route"
import {
	IntegrationConnectCta,
	IntegrationEmpty,
	IntegrationEmptyCard,
	IntegrationEmptyFeatures,
	IntegrationEmptyFooter,
	IntegrationEmptyHint,
	IntegrationEmptyMedia,
} from "../../../kit/IntegrationEmpty"
import { LiveChecklist } from "../../../kit/LiveChecklist"
import { RelativeTime } from "../../../kit/RelativeTime"

export {
	BRANCH_ABSENCE_COPY,
	inventoryIsStale,
} from "../../../../page/infra-integrations/planetscale/notices"

const INTEGRATION_HREF = hrefOf(AppRoute.SourcesNew({ search: { integration: "planetscale" } }))

/** Metrics arrived before and have stopped. */
export const MetricsNotice = <M>(h: Html.H<M>, status: V2PlanetScaleIntegration) => {
	const error = metricsLastError(status)
	const source = metricsAuthOf(status) === "api" ? "poll" : "scrape"
	return Alert(h, { variant: "warn" }).children(
		Icon(h, "AlertWarningIcon"),
		AlertTitle(h).children("Branch metrics stopped arriving"),
		AlertDescription(h).children(
			"Databases and branches are up to date, and query insights still work. Connections, CPU, memory, storage, and replica lag are not updating.",
			error !== null && ` The last ${source} failed: ${error}`,
		),
		AlertAction(h).children(
			LinkButton(h, { size: "sm", variant: "outline", href: INTEGRATION_HREF }, ["View integration"]),
		),
	)
}

export const RevokedNotice = <M>(h: Html.H<M>) =>
	Alert(h, { variant: "crit" }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children("PlanetScale authorization revoked"),
		AlertDescription(h).children(
			"Maple can no longer read this organization, so databases, branches, and metrics are frozen at their last known state. Reconnecting restores them.",
		),
		AlertAction(h).children(
			LinkButton(h, { size: "sm", href: INTEGRATION_HREF }, ["Reconnect PlanetScale"]),
		),
	)

export const InventoryNotice = <M>(
	h: Html.H<M>,
	options: Readonly<{
		lastInventoryAt: string | null
		lastInventoryError: string | null
		nowMs: number
		timeZone: string
	}>,
) => {
	const failing = options.lastInventoryError !== null
	return Alert(h, { variant: "warn" }).children(
		Icon(h, "AlertWarningIcon"),
		AlertTitle(h).children(
			failing ? "Inventory refresh is failing" : "Inventory hasn't refreshed recently",
		),
		failing
			? AlertDescription(h).children(
					"The database and branch list may be out of date. Metrics are unaffected.",
				)
			: AlertDescription(h).children(
					"The database and branch list may be out of date. Last refreshed",
					" ",
					options.lastInventoryAt === null
						? "never"
						: RelativeTime(h, {
								value: options.lastInventoryAt,
								nowMs: options.nowMs,
								timeZone: options.timeZone,
							}),
					".",
				),
	)
}

const BRAND = providerBrand("planetscale")

const FEATURES = [
	{
		label: "Utilization",
		title: "CPU, memory, connections",
		description: "Per branch, collected from PlanetScale every 5 minutes.",
	},
	{
		label: "Storage",
		title: "Disk headroom over time",
		description: "The slow-moving number nothing else in Maple reveals.",
	},
	{
		label: "Replication",
		title: "Replica lag per branch",
		description: "Catch a replica falling behind before your reads go stale.",
	},
]

/** Metrics have never arrived for this connection. */
export const SetupState = <M>(h: Html.H<M>, checks: ReadonlyArray<LiveCheck>) =>
	IntegrationEmpty(h).children(
		IntegrationEmptyFeatures(h, FEATURES),
		IntegrationEmptyCard(h).children(
			IntegrationEmptyMedia(h, BRAND),
			IntegrationEmptyHint(h, [
				"Branch metrics start arriving within minutes of connecting. Maple collects them on your PlanetScale authorization.",
			]),
			h.div.class("w-full max-w-md text-left").children(
				LiveChecklist(h, {
					title: "Checking the connection",
					rows: Arr.map(checks, (check) => ({ ...check })),
				}),
			),
			LinkButton(h, { href: INTEGRATION_HREF }, ["View integration"]),
			IntegrationEmptyFooter(h, ["Nothing to install · your databases below are already live."]),
		),
	)

/** Nothing connected: what the page will show, and the way into the connect flow. */
export const PlanetscaleConnectCta = <M>(h: Html.H<M>) =>
	IntegrationConnectCta(h, {
		brand: BRAND,
		features: FEATURES,
		hint: "Authorize your PlanetScale organization and Maple tracks every branch's health, with nothing to install.",
		label: "Connect PlanetScale",
		href: INTEGRATION_HREF,
	})
