/** The host detail's header (Effect UI), as `page/infra/hosts/detail/view-header`. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { formatLoad, formatPercent } from "@maple/ui/lib/format"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Predicate } from "effect"
import { formatBusyCores, formatBytesUsedOfTotal, severityLevel } from "../kit/format"
import { AppRoute, hrefOf } from "../../../route"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { HostStatusBadge, PlatformLabel } from "../../../kit/InfraRowParts"
import type { TimeSearch } from "../../../kit/view-tabs"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRail, StatRailItem, StatRailLoading } from "../../../kit/StatRail"
import type { HostSummary } from "../../../queries/infra"

/** The header row's title and actions, and what opens the page body. */
export type HostHeaderParts<M> = Readonly<{
	title: View.Content<M>
	actions: View.Children<M, never>
	body: View.Content<M>
}>

export const HostDetailHeaderLoading = <M>(h: Html.H<M>): HostHeaderParts<M> => ({
	title: h.div.children(
		Skeleton(h, { className: "h-7 w-72" }),
		Skeleton(h, { className: "mt-2 h-3 w-96" }),
	),
	actions: [],
	body: StatRailLoading(h),
})

export type HeaderInputs<M> = Readonly<{
	summary: HostSummary
	hostName: string
	nowMs: number
	/** The window's end: a host is judged as of what the page shows, as the hosts list does. */
	referenceTime: string
	timeSearch: TimeSearch
	timeZone: string
	canWiden: boolean
	onWiden: M
}>

const NoData = <M>(h: Html.H<M>, inputs: HeaderInputs<M>): HostHeaderParts<M> => {
	const hero = PageHeroParts(h, {
		kind: "Host",
		title: inputs.hostName,
		mono: true,
	})
	return {
		title: hero.title,
		actions: [],
		body: EmptyMessage(h, {
			dashed: true,
			className: "flex flex-wrap items-center justify-between gap-3 px-5 py-4 text-left",
		}).children(
			Typography(h, { size: "sm", tone: "muted", className: "min-w-0 flex-1" }).children(
				"This host sent no metrics in this window. It may have stopped reporting earlier. Try a wider range, or follow the checks below.",
			),
			HStack(h, { gap: "2", wrap: true, className: "shrink-0" }).children(
				...Arr.filter(
					[
						inputs.canWiden
							? Button(h, { variant: "outline", size: "sm" }, ["Show last 7 days"]).on(
									"click",
									inputs.onWiden,
								)
							: null,
						LinkButton(
							h,
							{
								variant: "outline",
								size: "sm",
								href: hrefOf(AppRoute.InfraHosts({ search: inputs.timeSearch })),
							},
							["Back to hosts"],
						),
					],
					Predicate.isNotNull,
				),
			),
		),
	}
}

export const HostDetailHeader = <M>(h: Html.H<M>, inputs: HeaderInputs<M>): HostHeaderParts<M> => {
	const summary = inputs.summary
	if (summary === null) return NoData(h, inputs)
	const meta = Arr.filter(
		[
			summary.osType ? HeroChip(h, [PlatformLabel(h, "os", summary.osType)]) : null,
			summary.hostArch ? HeroChip(h, [PlatformLabel(h, "arch", summary.hostArch)]) : null,
			summary.cloudProvider ? HeroChip(h, [PlatformLabel(h, "cloud", summary.cloudProvider)]) : null,
			summary.cloudRegion ? HeroChip(h, ["region ", summary.cloudRegion]) : null,
			RelativeTime(h, {
				value: summary.lastSeen,
				nowMs: inputs.nowMs,
				timeZone: inputs.timeZone,
				prefix: "last reported",
				className: typographyClass({ size: "2xs", tone: "subtle" }),
			}),
		],
		Predicate.isNotNull,
	)
	// A tile with a figure says of what ("19.2 GB / 35.4 GB"); without one it explains its tone.
	const percentItem = (eyebrow: string, value: number, detail: string | undefined) =>
		StatRailItem(h, {
			eyebrow,
			value: formatPercent(value),
			tone: severityLevel(value),
			subline: detail ?? "warn ≥ 80%",
			compact: true,
		})
	const hero = PageHeroParts(h, {
		kind: "Host",
		title: summary.hostName,
		mono: true,
		meta,
		trailing: Arr.filter(
			[HostStatusBadge(h, { lastSeen: summary.lastSeen, referenceMs: inputs.referenceTime })],
			Predicate.isNotNull,
		),
	})
	return {
		title: hero.title,
		actions: [],
		body: StatRail(h).children(
			percentItem("CPU", summary.cpuPct, formatBusyCores(summary.cpuPct, summary.cpuCores)),
			percentItem(
				"Memory",
				summary.memoryPct,
				formatBytesUsedOfTotal(summary.memoryUsedBytes, summary.memoryTotalBytes),
			),
			percentItem(
				"Disk",
				summary.diskPct,
				formatBytesUsedOfTotal(summary.diskUsedBytes, summary.diskTotalBytes),
			),
			StatRailItem(h, {
				eyebrow: "Load 15m",
				value: formatLoad(summary.load15),
				compact: true,
			}),
		),
	}
}
