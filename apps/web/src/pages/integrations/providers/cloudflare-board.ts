/**
 * The connected Cloudflare card's zone board and Workers card, as
 * `page/infra-integrations/cloudflare/integration/view-cloudflare-board`.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { CloudflareServiceUsage } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import { EMPTY_VALUE, formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { LaneLink } from "@maple/views/kit/LaneLink"
import { Button } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { FilterChipItem } from "@maple/views/kit/FilterChip"
import { Panel, PanelHeader, PanelTitle } from "@maple/views/kit/Panel"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Order, Ordering, String as Str } from "effect"
import {
	CHIP_ORDER,
	rowHasData,
	type RowUsage,
	STATUS_META,
	type ZoneDetail,
	type ZoneEntry,
	type ZoneStatusInfo,
	type ZoneStatusKind,
	zoneStatus,
} from "../../infra-integrations/model/cloudflare/integration/cloudflare-derive"
import type { ZoneSortKey } from "../../infra-integrations/model/cloudflare/integration/cloudflare"
import { PROVIDERS } from "../../../kit/providers"
import { AppRoute, hrefOf } from "../../../route/index"
import { ColumnHead } from "../../../kit/DataTable"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import type { CloudflareCardModel } from "./cloudflare-model"
import { CloudflareCardMessage as Msg } from "./cloudflare-model"

type H = Html.H<Msg>
type Content = View.Content<Msg>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

/** What the board and the Workers card read besides the card's Model. */
export type BoardInputs = Readonly<{
	model: CloudflareCardModel
	grants: ReadonlyArray<Policy.Permission>
	/** The chart runtime has loaded: sparklines draw. */
	hasCharts: boolean
	clock: Clock
}>

const DETAILS_CLASS = "cursor-help font-medium underline decoration-dotted underline-offset-2"

export const DetailView = <M>(
	h: Html.H<M>,
	detail: ZoneDetail,
	clock: Clock,
): ReadonlyArray<View.Content<M> | string> =>
	detail._tag === "Text"
		? [detail.text]
		: detail._tag === "Since"
			? [RelativeTime(h, { value: detail.at, ...clock, prefix: detail.text })]
			: [
					detail.summary === detail.raw
						? h.span.class("line-clamp-2 break-words").children(detail.raw)
						: h.span.class("line-clamp-2 break-words").children(
								detail.summary,
								" ",
								h.span
									.attrs({
										"data-base-ui-tooltip-trigger": "",
										tabindex: "0",
										class: DETAILS_CLASS,
										"data-slot": "tooltip-trigger",
										...tooltipTrigger(detail.raw),
									})
									.children("Details"),
							),
				]

const SparkCell = (h: H, inputs: BoardInputs, name: string, usage: RowUsage) =>
	!inputs.hasCharts || usage.points.length < 2
		? null
		: h.div.class("h-5 w-16").children(
				Sparkline(h, {
					chartId: `cf-integration-spark-${Str.replace(/\W+/g, "_")(name)}`,
					values: usage.points,
					color: PROVIDERS.cloudflare.accent,
					className: "h-full w-full",
					revision: 0,
					curve: "monotone",
					fillOpacity: [0.35, 0],
					onMessage: () => Msg.SparklineEvent(),
				}),
			)

const ResourceRow = (
	h: H,
	inputs: BoardInputs,
	entry: ZoneEntry,
	status: ZoneStatusInfo,
	zoneLink: boolean,
) => {
	const usage = entry.usage
	const hasData = rowHasData(usage)
	const detail = () => DetailView(h, status.detail, inputs.clock)
	const body = [
		StatusDot(h, { tone: status.tone, className: "mt-[calc(--spacing(1)+1px)]" }),
		h.div.class("min-w-0 flex-1").children(
			TruncatedText(h, {
				text: entry.name,
				className: cn(
					typographyClass({ size: "xs", tone: "foreground", weight: "medium" }),
					zoneLink && "group-hover:text-primary",
				),
			}),
			h.div.class(cn("mt-0.5 text-2xs @lg:hidden", status.detailClass)).children(...detail()),
		),
		h.div
			.class(cn("hidden w-48 min-w-0 shrink-0 self-center text-2xs @lg:block", status.detailClass))
			.children(...detail()),
		HStack(h, {
			gap: "2.5",
			align: "center",
			justify: "end",
			className: "w-32 shrink-0 self-center",
		}).children(
			hasData && usage !== null ? SparkCell(h, inputs, entry.name, usage) : null,
			h.span
				.class("w-12 text-right text-xs font-medium tabular-nums text-foreground")
				.children(hasData && usage !== null ? formatNumber(usage.totalRequests) : EMPTY_VALUE),
		),
	]
	const rowClass = stripClass("row", "group flex items-start gap-3")
	return zoneLink
		? LaneLink(h, {
				isSelected: false,
				href: hrefOf(AppRoute.InfraCloudflareZone({ zoneName: entry.name, search: {} })),
				className: cn(
					rowClass,
					"hover:bg-surface-sunken active:bg-surface-sunken outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
				),
			}).children(...body)
		: HStack(h, { align: "start", className: rowClass }).children(...body)
}

interface Decorated {
	readonly entry: ZoneEntry
	readonly status: ZoneStatusInfo
	readonly requests: number
}

const sortZones = (zones: ReadonlyArray<Decorated>, key: ZoneSortKey, dir: "asc" | "desc") =>
	Arr.sort(zones, (a: Decorated, b: Decorated) => {
		const raw =
			key === "name"
				? Str.localeCompare(b.entry.name)(a.entry.name)
				: key === "requests"
					? Order.Number(a.requests, b.requests)
					: Order.Number(STATUS_META[a.status.kind].order, STATUS_META[b.status.kind].order)
		const primary = dir === "asc" ? raw : Ordering.reverse(raw)
		return primary !== 0 ? primary : Order.Number(b.requests, a.requests)
	})

export const ZoneBoard = (
	h: H,
	inputs: BoardInputs,
	options: Readonly<{
		zones: ReadonlyArray<ZoneEntry>
		usageLoaded: boolean
		banner: Content | null
		className: string
	}>,
) => {
	const model = inputs.model
	const decorated = Arr.map(options.zones, (entry) => ({
		entry,
		status: zoneStatus(entry, options.usageLoaded),
		requests: entry.usage?.totalRequests ?? 0,
	}))
	const counts = (kind: ZoneStatusKind) => Arr.filter(decorated, (zone) => zone.status.kind === kind).length
	const filter = model.zoneFilter
	const query = Str.toLowerCase(Str.trim(model.zoneSearch))
	const filtered = Arr.filter(
		decorated,
		(zone) =>
			(filter === "all" || zone.status.kind === filter) &&
			(query === "" || Str.includes(query)(Str.toLowerCase(zone.entry.name))),
	)
	const sorted = sortZones(filtered, model.zoneSort.key, model.zoneSort.dir)
	const head = (
		label: string,
		key: ZoneSortKey,
		width: string,
		extra: Partial<{ align: "right"; hidden: string }>,
	) =>
		ColumnHead(h, {
			label,
			width,
			...extra,
			sort: {
				isActive: model.zoneSort.key === key,
				dir: model.zoneSort.dir,
				onSort: Msg.ClickedZoneSort({ key }),
			},
		})
	return Panel(h, { edge: "subtle", className: cn("@container", options.className) }).children(
		PanelHeader(h, {
			className: "gap-2 border-border-subtle pl-4 pr-2.5",
			content: [
				HStack(h, { gap: "2" }).children(
					PanelTitle(h).children("Zones"),
					GatedControl(h, inputs, "integrations:manage", (isDisabled) => {
						const button = Button(h, { variant: "outline", size: "xs", isDisabled }, [
							"Manage zones",
						])
						return isDisabled ? button : button.on("click", Msg.ClickedManageZones())
					}),
				),
				HStack(h, { gap: "2", wrap: true, className: "ml-auto" }).children(
					ToggleGroup(h, {
						label: "Filter zones by status",
						values: [filter],
						highlightedIndex: model.zoneFilterIndex,
						onClick: (value, index) => Msg.ClickedZoneFilter({ value, index }),
						onArrow: (index) => Msg.ArrowedZoneFilter({ index }),
						isConnected: false,
						size: "xs",
						className: "gap-1.5",
						items: [
							FilterChipItem(h, { value: "all", label: "All", count: decorated.length }),
							...Arr.map(
								Arr.filter(CHIP_ORDER, (kind) => counts(kind) > 0),
								(kind) =>
									FilterChipItem(h, {
										value: kind,
										label: STATUS_META[kind].label,
										count: counts(kind),
										tone: STATUS_META[kind].tone,
									}),
							),
						],
					}),
					SearchInput(h, {
						id: "cloudflare-zone-search",
						className: "w-full sm:w-44",
						value: model.zoneSearch,
						placeholder: "Filter zones…",
						ariaLabel: "Filter zones by name",
						onInput: (value) => Msg.ChangedZoneSearch({ value }),
						onClear: Msg.ChangedZoneSearch({ value: "" }),
					}),
				),
			],
		}),
		options.banner === null ? null : h.div.class("px-4 pt-3").children(options.banner),
		VStack(h).children(
			HStack(h, {
				gap: "3",
				align: "center",
				className: "border-b border-border-subtle px-4 py-2",
			}).children(
				h.span.attrs({ "aria-hidden": "true", class: "size-1.5 shrink-0" }),
				head("Zone", "name", "min-w-0 flex-1", {}),
				head("Status", "status", "w-48", { hidden: "hidden @lg:flex" }),
				head("24h requests", "requests", "w-32", { align: "right" }),
			),
			sorted.length === 0
				? EmptyMessage(h, { className: "px-4 py-10" }).children(
						query !== ""
							? `No zones match "${Str.trim(model.zoneSearch)}"`
							: "No zones in this state",
					)
				: h.div
						.class("max-h-[22rem] overflow-y-auto overscroll-contain")
						.children(
							...Arr.map(sorted, (zone) =>
								ResourceRow(h, inputs, zone.entry, zone.status, zone.requests > 0),
							),
						),
		),
	)
}

const WORKERS_COLLAPSED_COUNT = 6

const WorkerRow = (h: H, service: CloudflareServiceUsage) =>
	HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		className: stripClass("insetRow"),
	}).children(
		HStack(h, { gap: "2.5", shrink: true, as: "span" }).children(
			StatusDot(h, { tone: service.totalRequests > 0 ? "ok" : "neutral" }),
			TruncatedText(h, {
				text: service.displayName,
				className: typographyClass({ size: "xs", tone: "foreground", weight: "medium" }),
			}),
		),
		Typography(h, {
			size: "xs",
			tone: "foreground",
			weight: "medium",
			numeric: true,
			className: "shrink-0",
		}).children(service.totalRequests > 0 ? formatNumber(service.totalRequests) : EMPTY_VALUE),
	)

export const WorkersCard = (
	h: H,
	inputs: BoardInputs,
	options: Readonly<{
		entry: ZoneEntry
		services: ReadonlyArray<CloudflareServiceUsage>
		usageLoaded: boolean
	}>,
) => {
	const aggregate = zoneStatus(options.entry, options.usageLoaded)
	const clock = inputs.clock
	const scripts = Arr.sort(
		options.services,
		Order.flip(Order.mapInput(Order.Number, (service: CloudflareServiceUsage) => service.totalRequests)),
	)
	const expanded = inputs.model.workersExpanded
	const visible = expanded ? scripts : scripts.slice(0, WORKERS_COLLAPSED_COUNT)
	return Panel(h, { edge: "subtle", className: "h-fit lg:w-72 lg:shrink-0 xl:w-80" }).children(
		PanelHeader(h, {
			className: "border-border-subtle py-3",
			title: "Workers",
			action: TextLink(h, {
				size: "xs",
				href: hrefOf(AppRoute.ServiceMap({ search: {} })),
				tone: "muted",
			}).children("View on map →"),
		}),
		aggregate.kind === "issue" || aggregate.kind === "no-data"
			? h.div
					.class(cn("border-b border-border-subtle px-4 py-2 text-2xs", aggregate.detailClass))
					.children(...DetailView(h, aggregate.detail, clock))
			: null,
		scripts.length === 0
			? HStack(h, { gap: "2.5", align: "center", className: "px-4 py-3" }).children(
					StatusDot(h, { tone: aggregate.tone }),
					h.span
						.class(cn("text-2xs", aggregate.detailClass))
						.children(...DetailView(h, aggregate.detail, clock)),
				)
			: VStack(h, { className: "px-4 pb-2 pt-1" }).children(
					...Arr.map(visible, (service) => WorkerRow(h, service)),
					scripts.length > WORKERS_COLLAPSED_COUNT
						? TextLinkButton(h, {
								tone: "muted",
								size: "2xs",
								weight: "normal",
								className: "justify-start pb-1 pt-2.5",
							})
								.on("click", Msg.ClickedWorkersExpand())
								.children(
									expanded
										? "Show fewer"
										: `Showing ${visible.length} of ${scripts.length} · View all →`,
								)
						: null,
				),
	)
}
