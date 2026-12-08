// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cost page's Sources panel: each connection that supplies cost, and how far its sync is. */
import type { CostSourceStatus, CostSourceSummary } from "@maple/domain/http"
import { formatNumber, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { Array as Arr, String as Str } from "effect"
import { RelativeTime } from "../../../kit/RelativeTime"
import { CREDENTIAL_COPY } from "../shared/credential-copy"
import { formatDay, requestsCost } from "../shared/derive"
import { COST_PROVIDERS, type CostProviderEntry } from "../shared/providers"
import {
	AWS_INTEGRATION_HREF,
	GCP_INTEGRATION_HREF,
	PLANETSCALE_INTEGRATION_HREF,
	VERCEL_INTEGRATION_HREF,
} from "./add-source/parts"
import { CostMessage as Msg } from "./messages"
import type { H } from "./view-state"

const STATUS = {
	ok: { label: "Synced", variant: "ok" },
	syncing: { label: "Syncing history", variant: "info" },
	pending: { label: "Waiting for first sync", variant: "muted" },
	paused: { label: "Paused", variant: "muted" },
	held: { label: "On hold", variant: "muted" },
	error: { label: "Sync failing", variant: "crit" },
} as const satisfies Record<
	CostSourceStatus,
	Readonly<{ label: string; variant: "ok" | "info" | "muted" | "crit" }>
>

export type SourcesOptions = Readonly<{
	nowMs: number
	timeZone: string
	/** A write is in flight: the row actions wait for it. */
	isBusy: boolean
	/** False until the viewer's grants are read. */
	showsActions: boolean
	/** Why the viewer may not replace or remove sources: the row actions show disabled with it. */
	lockReason: string | null
}>

type RowOptions = SourcesOptions & Readonly<{ isRepeated: boolean }>

/** The account as its row names it: a Vercel team's slug, else the id the provider knows it by. */
const accountOf = (source: CostSourceSummary): string => source.accountName ?? source.accountId

/**
 * What a row's action is called to assistive technology: the action on the provider's source, and
 * the account too when the org has several sources of that provider ("Remove GitHub source acme-labs").
 */
const actionName = (action: string, source: CostSourceSummary, isRepeated: boolean): string =>
	isRepeated ? `${action} ${accountOf(source)}` : action

const RowButton = (h: H, label: string, name: string, onClick: Msg, options: RowOptions) => {
	const control = Button(
		h,
		{ variant: "ghost", size: "sm", isDisabled: options.isBusy || options.lockReason !== null },
		[label],
	)
		.attr("aria-label", name)
		.on("click", onClick)
	return options.lockReason === null ? control : LockedControl(h, options.lockReason, control)
}

/** Where the source's connection is changed: an account's Cost module, a team's token, an organization's grant. */
const ConnectionLink = (h: H, name: string, href: string, lockReason: string | null) =>
	lockReason === null
		? LinkButton(h, { variant: "ghost", size: "sm", href }, ["Manage connection"]).attr(
				"aria-label",
				name,
			)
		: LockedControl(
				h,
				lockReason,
				Button(h, { variant: "ghost", size: "sm", isDisabled: true }, ["Manage connection"]).attr(
					"aria-label",
					name,
				),
			)

/**
 * What a row offers: an AWS source is its connection's, a pasted credential's is replaced or removed
 * here, and a GitHub one only leaves. A Vercel, PlanetScale or Google Cloud one leaves here too, and
 * links to its connection.
 */
const Actions = (h: H, source: CostSourceSummary, options: RowOptions) => {
	const { name } = COST_PROVIDERS[source.provider]
	const named = (action: string) => actionName(action, source, options.isRepeated)
	const remove = RowButton(
		h,
		"Remove",
		named(`Remove ${name} source`),
		Msg.ClickedRemoveSource({ sourceId: source.id }),
		options,
	)
	const manage = (href: string) =>
		ConnectionLink(h, named(`Manage ${name} connection`), href, options.lockReason)
	switch (source.provider) {
		case "openrouter":
		case "cloudflare":
		case "anthropic":
		case "openai":
		case "morph": {
			const { label } = CREDENTIAL_COPY[source.provider].replace
			return [
				RowButton(
					h,
					label,
					// "Replace key" as "Replace OpenRouter key".
					named(Str.replace("Replace", `Replace ${name}`)(label)),
					Msg.ClickedReplaceCredential({ provider: source.provider }),
					options,
				),
				remove,
			]
		}
		case "github":
			return [remove]
		case "vercel":
			return [manage(VERCEL_INTEGRATION_HREF), remove]
		case "planetscale":
			return [manage(PLANETSCALE_INTEGRATION_HREF), remove]
		case "gcp":
			return [manage(GCP_INTEGRATION_HREF), remove]
		case "aws":
			return [manage(AWS_INTEGRATION_HREF)]
	}
}

/** What the provider billed the account for Maple's requests this month; nothing where requests are free. */
const requestsFact = (source: CostSourceSummary): ReadonlyArray<string> => {
	const cost = requestsCost(source.provider, source.requestsThisMonth)
	return cost === null
		? []
		: [
				`${formatNumber(source.requestsThisMonth)} provider ${pluralize(source.requestsThisMonth, "request")} this month (${cost})`,
			]
}

/** How far the sync is: the newest day, how far back history goes, and when it last ran. */
const facts = (h: H, source: CostSourceSummary, options: SourcesOptions) => [
	...(source.watermarkDate === null ? [] : [`Synced through ${formatDay(source.watermarkDate)}`]),
	...(source.historyComplete
		? ["History complete"]
		: source.backfillDate === null
			? []
			: [`History back to ${formatDay(source.backfillDate, true)}`]),
	...(source.lastSyncedAt === null
		? []
		: [
				HStack(h, { gap: "1", inline: true, as: "span" }).children(
					"Last sync",
					RelativeTime(h, {
						value: source.lastSyncedAt,
						nowMs: options.nowMs,
						timeZone: options.timeZone,
					}),
				),
			]),
	...requestsFact(source),
]

/** What the status alone does not say: why a sync fails or waits, and what pausing keeps. */
const Note = (h: H, source: CostSourceSummary) =>
	source.status === "error" && source.lastError !== null
		? Typography(h, { size: "xs", tone: "error", as: "p" }).children(source.lastError)
		: source.status === "paused"
			? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"This connection no longer supplies cost. Its history stays.",
				)
			: // Held is not a failure: the reason reads as a note, not as an error.
				source.status === "held" && source.lastError !== null
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(source.lastError)
				: null

const SourceRow = (h: H, source: CostSourceSummary, options: RowOptions) => {
	const provider: CostProviderEntry = COST_PROVIDERS[source.provider]
	const status = STATUS[source.status]
	return HStack(h, { as: "li", gap: "3", align: "start", className: stripClass("row", "py-3") })
		.key(source.id)
		.children(
			Icon(h, provider.icon, { size: 18, className: cn("mt-0.5 shrink-0", provider.iconClassName) }),
			VStack(h, { gap: "1", grow: true, shrink: true }).children(
				// The actions share the title's line, so the facts below keep the row's width on a phone.
				HStack(h, { gap: "2", wrap: true, justify: "between", className: "gap-y-1" }).children(
					HStack(h, { gap: "2", wrap: true }).children(
						Typography(h, { size: "sm", weight: "medium" }).children(provider.name),
						Typography(h, { size: "xs", tone: "muted", mono: true }).children(accountOf(source)),
						Badge(h, { variant: status.variant, size: "sm" }).children(status.label),
					),
					options.showsActions &&
						HStack(h, { gap: "1", className: "-my-1 shrink-0" }).children(
							Actions(h, source, options),
						),
				),
				HStack(h, { gap: "4", wrap: true, className: "gap-y-0.5" }).children(
					Arr.map(facts(h, source, options), (fact) =>
						Typography(h, { size: "xs", tone: "muted" }).children(fact),
					),
				),
				// What the provider's source says about its own figures, whatever its status.
				provider.sourceNote !== undefined &&
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(provider.sourceNote),
				Note(h, source),
			),
		)
}

/** Each connection that supplies cost, and how far its sync is. */
export const SourcesSection = (h: H, sources: ReadonlyArray<CostSourceSummary>, options: SourcesOptions) =>
	Panel(h).children(
		// Add source is in the page header, in sight without scrolling to this panel.
		PanelHeader(h, { title: "Sources" }),
		VStack(h, { as: "ul", gap: "0" }).children(
			Arr.map(sources, (source) =>
				SourceRow(h, source, {
					...options,
					// Several sources of one provider: their actions name the account too.
					isRepeated: Arr.filter(sources, (other) => other.provider === source.provider).length > 1,
				}),
			),
		),
	)
