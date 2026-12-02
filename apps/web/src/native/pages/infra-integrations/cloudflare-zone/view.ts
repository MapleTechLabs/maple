// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The zone page's header, empty state and traffic tab (Effect UI), as the Foldkit `cloudflare/zone/view`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { LinkButton } from "@maple/views/kit/Button"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Array as Arr } from "effect"
import type { ZoneDetail } from "../../../../page/infra-integrations/cloudflare/data"
import type { CloudflareIngestPhase } from "../../../../page/infra-integrations/cloudflare/ingest-phase"
import { docsUrl } from "../../../../page/kit/docs"
import { AppRoute, hrefOf } from "../../../../route"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { IngestEmpty } from "../cloudflare-list/ingest"
import type { ZoneAccount, ZoneTab, ZoneTabOption } from "./derive"

export type HeaderInputs<M> = Readonly<{
	zoneName: string
	tab: ZoneTab
	tabs: ReadonlyArray<ZoneTabOption>
	severity: Tone | null
	account: ZoneAccount | null
	chips: View.Content<M> | null
	filterButton: View.Content<M> | null
	onTab: (tab: ZoneTab) => M
}>

/** The title, the account and filter chips, and the tab switch when DNS or security has data. */
export const Header = <M>(h: Html.H<M>, inputs: HeaderInputs<M>) => {
	const { account, tabs } = inputs
	const accountChip =
		account === null
			? null
			: account.multi
				? h.a
						.attr("href", hrefOf(AppRoute.InfraCloudflare({ search: { account: account.id } })))
						.children(HeroChip(h, ["account ", account.name]))
				: HeroChip(h, ["account ", account.name])
	const hero = PageHeroParts(h, {
		kind: "Zone",
		leading: inputs.severity === null ? undefined : StatusDot(h, { tone: inputs.severity, size: "lg" }),
		title: inputs.zoneName,
		meta: Arr.filter(
			[accountChip, inputs.chips, inputs.filterButton],
			(part): part is View.Content<M> => part !== null,
		),
	})
	const tabSwitch =
		tabs.length > 1
			? SegmentedSelect(h, {
					size: "xs",
					ariaLabel: "Zone view",
					options: tabs,
					value: Arr.some(tabs, (t) => t.value === inputs.tab) ? inputs.tab : "traffic",
					onChange: inputs.onTab,
				})
			: null
	return { title: hero.title, tabSwitch, body: hero.body }
}

export const ZoneEmpty = <M>(h: Html.H<M>) =>
	Empty(h, "py-16").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "CloudflareBrandIcon", { size: 16 })),
			EmptyTitle(h).children("No traffic for this zone in this window"),
			EmptyDescription(h).children(
				"Widen the time range, clear the filters, or check the zone list for where traffic is landing.",
			),
		),
		EmptyActions(h).children(
			LinkButton(
				h,
				{ variant: "outline", size: "sm", href: hrefOf(AppRoute.InfraCloudflare({ search: {} })) },
				["Back to zones"],
			),
			DocsLink(h, docsUrl("cloudflare")),
		),
	)

export const TrafficLoading = <M>(h: Html.H<M>) =>
	h.div
		.class("space-y-6")
		.children(Skeleton(h, { className: "h-80 w-full" }), Skeleton(h, { className: "h-64 w-full" }))

export type TrafficInputs<M> = Readonly<{
	detail: ZoneDetail | null
	isWaiting: boolean
	failure: Parameters<typeof ErrorState>[1]["failure"] | null
	phase: CloudflareIngestPhase | null
	signals: (detail: ZoneDetail, isWaiting: boolean) => View.Content<M>
	breakdown: View.Content<M>
}>

/** The strips over the breakdown; before any data is collected, the ingest state instead. */
export const Traffic = <M>(h: Html.H<M>, inputs: TrafficInputs<M>) => {
	const detail = inputs.detail
	if (detail === null)
		return inputs.failure === null ? TrafficLoading(h) : ErrorState(h, { failure: inputs.failure })
	if (detail.statusBuckets.length === 0 && !inputs.isWaiting) {
		// Before any data is collected, "this zone has no traffic" would be the wrong thing to say.
		const phase = inputs.phase
		if (phase !== null && phase.kind !== "live" && phase.kind !== "backfilling")
			return IngestEmpty(h, phase)
		return ZoneEmpty(h)
	}
	return h.div.class("space-y-6").children(inputs.signals(detail, inputs.isWaiting), inputs.breakdown)
}

/** The banner while the zone's account sync fails. */
export const ZoneErrorBanner = <M>(h: Html.H<M>, zoneError: string) =>
	h.div
		.class("rounded-md bg-severity-error-a2 px-3 py-2 text-xs text-foreground")
		.children(
			"This zone isn't syncing (",
			zoneError,
			"). The strips stop at its last sync; the gap is missing data, not quiet traffic.",
		)

export type ThemeReady = Readonly<{ theme: ThemeColors; timeZone: string }>
