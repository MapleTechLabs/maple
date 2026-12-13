// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The connected Cloudflare card's smaller parts, as `view-cloudflare-connected` and `../ingest`:
 * the accounts strip, the stat rail, the account-wide banner and the ingest-phase banner.
 */
import type { Html } from "effect/ui/html"
import type { CloudflareIntegrationStatus, CloudflareUsageResponse } from "@maple/domain/http"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Delta } from "@maple/views/kit/Delta"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { Item, ItemActions, ItemContent, ItemMedia } from "@maple/views/kit/Item"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Spinner } from "@maple/views/kit/Spinner"
import { TextLink } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import {
	accountErrorOf,
	type ConnectedAccountEntry,
	toRowUsage,
	workerServicesOf,
} from "../../infra-integrations/model/cloudflare/integration/cloudflare-derive"
import {
	type CloudflareIngestPhase,
	describeCloudflareIngestPhase,
} from "../../infra-integrations/model/cloudflare/ingest-phase"
import { PROVIDERS } from "../../../kit/providers"
import { AppRoute, hrefOf } from "../../../route/index"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { CloudflareCardMessage as Msg } from "./cloudflare-model"

type H = Html.H<Msg>

export const AccountsStrip = (h: H, accounts: ReadonlyArray<ConnectedAccountEntry>) =>
	accounts.length < 2
		? null
		: Panel(h, { edge: "subtle" }).children(
				PanelHeader(h, {
					title: `Connected accounts (${accounts.length})`,
					className: "border-border-subtle",
				}),
				DividedList(h, { as: "ul", bordered: false }).children(
					...Arr.map(accounts, (account) =>
						Item(h, { variant: "flush", size: "lg", className: "py-2.5", tag: "li" }).children(
							ItemMedia(h).children(
								Icon(h, "CloudflareMonoIcon", {
									size: 16,
									className: "text-muted-foreground",
								}),
							),
							ItemContent(h, "gap-0").children(
								TruncatedText(h, {
									text: account.accountName ?? account.accountId,
									className: typographyClass({ size: "sm", weight: "medium" }),
								}),
								TruncatedText(h, {
									text: account.accountId,
									mono: true,
									className: typographyClass({ size: "2xs", tone: "muted" }),
								}),
							),
							ItemActions(h, "gap-1.5").children(
								account.revoked
									? Badge(h, { variant: "crit" }).children("Reconnect required")
									: !account.analyticsCapable
										? Badge(h, { variant: "warn" }).children("Needs updated access")
										: null,
								Typography(h, { size: "xs", tone: "muted" }).children(
									countLabel(account.zoneCount, "zone"),
								),
							),
						),
					),
				),
			)

/** Quiet unless traffic moved. */
const trafficDelta = (h: H, usage: CloudflareUsageResponse) => {
	const previous = usage.previousTotalRequests
	if (previous === null || previous === undefined) return "Requests · last 24h"
	if (previous === 0) return usage.totalRequests > 0 ? "First 24h of traffic" : "Requests · last 24h"
	return Delta(h, {
		current: usage.totalRequests,
		previous,
		flatThreshold: 0.005,
		muteWorse: true,
		suffix: "vs previous 24h",
	})
}

export const StatCards = (h: H, usage: CloudflareUsageResponse | null) => {
	if (usage === null)
		return h.div
			.class("flex flex-col gap-3 sm:flex-row")
			.children(...Arr.map([0, 1, 2], () => Skeleton(h, { className: "h-[104px] flex-1 rounded-md" })))
	const workerServices = workerServicesOf(usage)
	const totalPoints = usage.totalRequests > 0 ? toRowUsage(usage, usage.services).points : undefined
	const active = Arr.filter(workerServices, (service) => service.totalRequests > 0)
	const invocations = Arr.reduce(workerServices, 0, (sum, service) => Num.sum(sum, service.totalRequests))
	const workerPoints = invocations > 0 ? toRowUsage(usage, workerServices).points : undefined
	return StatRail(h, { columns: 3 }).children(
		StatRailItem(h, {
			eyebrow: "Traffic · 24h",
			value: formatNumber(usage.totalRequests),
			spark: totalPoints,
			sparkColor: PROVIDERS.cloudflare.accent,
			subline: trafficDelta(h, usage),
		}),
		StatRailItem(h, {
			eyebrow: "Workers",
			value: `${active.length} active`,
			spark: workerPoints,
			sparkColor: PROVIDERS.cloudflare.accent,
			subline:
				invocations > 0
					? `${formatNumber(invocations)} invocations · on service map`
					: "Scripts appear once they serve traffic",
		}),
		StatRailItem(h, {
			compact: true,
			eyebrow: "Firewall · 24h",
			value: `${formatNumber(usage.firewallBlockedEvents ?? 0)} blocked`,
			subline: "DNS analytics alongside traces",
			action: TextLink(h, {
				href: hrefOf(AppRoute.InfraCloudflare({ search: {} })),
				tone: "muted",
				size: "2xs",
				className: "shrink-0",
			}).children("Open", Icon(h, "ArrowRightIcon", { size: 12 })),
		}),
	)
}

/** A Connect-flow button: Update access, Reconnect. */
export const ConnectAction = (h: H, isStarting: boolean, label: string, variant?: "outline") =>
	Button(h, { size: "sm", variant, isDisabled: isStarting, isLoading: isStarting }, [label]).on(
		"click",
		Msg.ClickedConnect(),
	)

const TOOLTIP_TRIGGER_CLASS =
	"w-fit cursor-help text-xs font-medium text-muted-foreground underline decoration-dotted underline-offset-2"

/** The whole-account banner: missing analytics scopes, or an account-wide failure. */
export const AccountBanner = (h: H, status: CloudflareIntegrationStatus, isStarting: boolean) => {
	if (!status.analyticsCapable)
		return Alert(h, { variant: "warn" }).children(
			Icon(h, "CircleWarningIcon"),
			AlertTitle(h).children("Update access to collect analytics"),
			AlertDescription(h).children(
				"Maple needs updated Cloudflare permissions to read traffic analytics from this account.",
			),
			AlertAction(h).children(ConnectAction(h, isStarting, "Update access")),
		)
	const error = accountErrorOf(status)
	if (error === null) return null
	return Alert(h, { variant: error.tone }).children(
		Icon(h, "CircleWarningIcon"),
		AlertTitle(h).children("Traffic collection paused"),
		AlertDescription(h).children(
			h.span.children(error.summary),
			error.summary !== error.raw
				? h.span
						.attrs({
							"data-base-ui-tooltip-trigger": "",
							class: TOOLTIP_TRIGGER_CLASS,
							"data-slot": "tooltip-trigger",
						})
						.children("Error details")
				: null,
		),
		AlertAction(h).children(ConnectAction(h, isStarting, "Reconnect", "outline")),
	)
}

const isWorking = (phase: CloudflareIngestPhase): boolean =>
	phase.kind === "discovering" || phase.kind === "collecting" || phase.kind === "backfilling"

/** How far a fresh connection is from real numbers; nothing once everything is live. */
export const IngestBanner = (h: H, phase: CloudflareIngestPhase) => {
	if (phase.kind === "live") return null
	const { title, description, tone } = describeCloudflareIngestPhase(phase)
	return Alert(h, { variant: tone }).children(
		isWorking(phase)
			? Spinner(h, undefined, 16)
			: Icon(h, tone === "warn" ? "CircleWarningIcon" : "CircleInfoIcon", { size: 16 }),
		AlertTitle(h).children(title),
		AlertDescription(h).children(description),
	)
}
