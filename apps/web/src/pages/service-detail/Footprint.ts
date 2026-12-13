// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { resourceKind, resourceName, type ResourceKind } from "../../kit/deployment-resources"
import { ResourceKindLabel } from "../../kit/ResourceKindLabel"
import { severityLevel } from "../infra/kit/format"
import { BAR_FILL, BAR_VALUE_TONE } from "../../kit/severity-tokens"
import {
	countLabel,
	EMPTY_VALUE,
	formatNumber,
	formatPercent,
	formatStorageBytes,
} from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import * as AsyncData from "@maple/views/data/async-data"
import { AppRoute, hrefOf } from "../../route"
import { type IconName } from "@maple/views/kit/icon.helpers"
import { pickTimeSearch } from "../../kit/view-tabs"
import { type RuntimeLink, runtimeLink, workloadLink } from "../../kit/service-runtimes"
import { type DependencyKind, type StripTarget, stripTargets } from "./derive-panels"
import { ServiceDetailMessage as Message } from "./messages"
import { SNAPSHOT_BATCH, type Detail } from "./state"
import type { UsageTotals } from "./data"
import { sectionCard, viewAllButton } from "./panels"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { MoreChipsButton } from "../../kit/MoreChipsButton"
import { Delta } from "@maple/views/kit/Delta"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Item, ItemActions, ItemContent, ItemDescription, ItemTitle } from "@maple/views/kit/Item"
import { Meter } from "@maple/views/kit/Meter"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const allEnvironments = (h: H) => Typography(h, { size: "3xs", tone: "subtle" }).children("all environments")

const USAGE_STATS: ReadonlyArray<{
	readonly key: keyof UsageTotals
	readonly label: string
	readonly format: (value: number) => string
}> = [
	{ key: "logs", label: "Logs", format: formatNumber },
	{ key: "traces", label: "Spans", format: formatNumber },
	{ key: "metrics", label: "Metrics", format: formatNumber },
	{ key: "dataSize", label: "Stored", format: formatStorageBytes },
]

/** The window's ingest as four figures; nothing while loading, on error or with no data. */
const usageBody = (h: H, model: Detail) => {
	const usage = AsyncData.getOrElse(model.usage, () => null)
	if (usage === null) return null
	const { totals, previous } = usage
	if (totals.logs === 0 && totals.traces === 0 && totals.metrics === 0 && totals.dataSize === 0) return null
	return h.div.class("grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4").children(
		Arr.map(USAGE_STATS, (stat) =>
			VStack(h, { gap: "0.5" })
				.key(stat.key)
				.children(
					Typography(h, { size: "2xs", tone: "muted" }).children(stat.label),
					Typography(h, {
						size: "sm",
						tone: "foreground",
						weight: "medium",
						numeric: true,
					}).children(stat.format(totals[stat.key])),
					Delta(h, {
						current: totals[stat.key],
						...(previous !== null && { previous: previous[stat.key] }),
						suffix: "vs prev",
						flatThreshold: 0.005,
						className: typographyClass({ size: "3xs", tone: "muted" }),
					}),
				),
		),
	)
}

/** `MeterRow`: label lane, the utilisation bar, the value lane. */
const meterRow = (h: H, label: string, fraction: number) => {
	const finite = Number.isFinite(fraction)
	const clamped = finite ? Num.ReducerMax.combine(0, Num.ReducerMin.combine(1, fraction)) : 0
	const level = severityLevel(clamped)
	return HStack(h, { gap: "2", align: "center", className: "leading-none" })
		.key(label)
		.children(
			h.span
				.class(cn("w-8", "shrink-0 font-mono text-3xs tracking-caption text-foreground-subtle"))
				.children(label),
			Meter(h, {
				value: clamped,
				corners: "hairline",
				className: "h-[3px] flex-1",
				fillClassName: BAR_FILL[level],
			}),
			h.span
				.class(cn("w-9", "shrink-0 text-right text-2xs tabular-nums", BAR_VALUE_TONE[level]))
				.children(finite ? formatPercent(fraction) : EMPTY_VALUE),
		)
}

const runsOnRow = (
	h: H,
	link: RuntimeLink,
	extra: { readonly count?: string; readonly meters: ReadonlyArray<View.Content<Message>> },
) =>
	Item(h, { variant: "flush", className: "gap-x-3 gap-y-1.5 px-4 py-2.5" }).children(
		h.a
			.class(
				"group flex min-w-0 flex-1 items-center gap-2.5 rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
			)
			.attr("href", link.href)
			.children(
				Icon(h, link.icon, { size: 14, className: "shrink-0" }),
				ItemContent(h, "gap-0 leading-tight").children(
					ItemTitle(
						h,
						"block truncate font-mono text-xs font-normal text-foreground group-hover:text-primary",
					).children(link.name),
					ItemDescription(
						h,
						typographyClass({ size: "3xs", tone: "subtle", truncate: true }),
					).children(Arr.join([link.label, ...link.location], " · ")),
				),
			),
		extra.count === undefined
			? []
			: [
					ItemActions(
						h,
						typographyClass({
							size: "2xs",
							tone: "muted",
							numeric: true,
							className: "shrink-0",
						}),
					).children(extra.count),
				],
		extra.meters.length === 0
			? []
			: [
					h.div
						.class(cn(vstackClass({ gap: "1" }), "max-w-[280px] basis-full pl-6"))
						.children(extra.meters),
				],
	)

const declaredResources = (model: Detail) =>
	Arr.flatMap(model.snapshots, (snapshot) => {
		const d = AsyncData.getOrElse(snapshot, () => null)
		if (!d) return []
		return Arr.flatMap(d.snapshot?.resources ?? [], (r) =>
			r.service === model.serviceName ? [{ deployment: d, resource: r }] : [],
		)
	})

/** Deployment mappings are scoped to this environment. Metrics cover all environments. */
export function serviceRuntimeTitle(h: H, model: Detail) {
	const declared = Arr.map(declaredResources(model), ({ resource }) => resourceKind(resource.type))
	const observed = Arr.map(
		AsyncData.getOrElse(model.runtimes, () => []),
		(r): ResourceKind => {
			const { icon, label } = runtimeLink(r, {})
			return { icon, label: r.kind === "cloudflareWorker" ? "Cloudflare Worker" : label }
		},
	)
	const kinds = declared.length > 0 ? declared : observed
	const unique = new Map(Arr.map(kinds, (k) => [k.label, k] as const))
	return ResourceKindLabel(h, [...unique.values()], "xs")
}

const declaredBody = (h: H, model: Detail) => {
	const resources = declaredResources(model)
	const failed = Arr.some(model.snapshots, AsyncData.isFailure)
	const stale = Arr.some(model.snapshots, AsyncData.isStale)
	const loading = Arr.some(model.snapshots, AsyncData.isLoading)
	const next = Num.ReducerMin.combine(SNAPSHOT_BATCH, model.moreSnapshots)
	if (resources.length === 0 && !failed && !stale && !loading && next === 0) return null
	return DividedList(h, { as: "ul", bordered: false, className: "-mx-4" }).children(
		failed || stale || loading
			? h.li
					.class("px-4 py-2 text-xs text-muted-foreground")
					.children(
						failed
							? "Couldn't load all deployment resources. Reload to try again."
							: stale
								? "Couldn't refresh deployment resources. Showing previous results."
								: "Loading deployment resources…",
					)
			: null,
		...Arr.map(resources, ({ deployment: d, resource: r }) => {
			const link: RuntimeLink = {
				key: `${d.id}/${r.fqn}`,
				...resourceKind(r.type),
				name: resourceName(r),
				location: Arr.filter(
					[
						`${d.stack}/${d.stage}`,
						d.snapshot?.region ?? "",
						d.outcome === "failed" ? "failed run" : "",
					],
					(v) => v !== "",
				),
				href: hrefOf(AppRoute.Deployments({ search: { id: d.id } })),
			}
			return h.li.key(link.key).children(runsOnRow(h, link, { meters: [] }))
		}),
		next > 0 && !loading
			? h.li
					.class("p-1")
					.children(
						Button(h, { variant: "ghost-muted", size: "sm", className: "w-full" }, [
							`Load ${next} more snapshot${next === 1 ? "" : "s"}${
								model.moreSnapshots > next ? " (" + model.moreSnapshots + " remaining)" : ""
							}`,
						]).on("click", Message.ClickedMoreSnapshots()),
					)
			: null,
	)
}

/** Where the service runs: its platform resources, then its Kubernetes workloads. Nothing while empty. */
const runsOnBody = (h: H, model: Detail) => {
	const runtimes = AsyncData.getOrElse(model.runtimes, () => [])
	const workloads = AsyncData.getOrElse(model.workloads, () => [])
	if (runtimes.length === 0 && workloads.length === 0) return null
	const time = pickTimeSearch(model.search)
	return DividedList(h, { as: "ul", bordered: false, className: "-mx-4" }).children(
		Arr.map(runtimes, (runtime) => {
			const link = runtimeLink(runtime, time)
			return h.li.key(link.key).children(runsOnRow(h, link, { meters: [] }))
		}),
		Arr.map(workloads, (workload) => {
			const link = workloadLink(workload, time)
			const meters = [
				...(workload.avgCpuLimitUtilization === null
					? []
					: [meterRow(h, "CPU", workload.avgCpuLimitUtilization)]),
				...(workload.avgMemoryLimitUtilization === null
					? []
					: [meterRow(h, "MEM", workload.avgMemoryLimitUtilization)]),
			]
			return h.li
				.key(link.key)
				.children(runsOnRow(h, link, { count: countLabel(workload.podCount, "pod"), meters }))
		}),
	)
}

const KIND_ICON = new Map<DependencyKind, IconName>([
	["database", "DatabaseIcon"],
	["http", "GlobeIcon"],
	["messaging", "PaperPlaneIcon"],
	["rpc", "NetworkNodesIcon"],
])

const STRIP_LIMIT = 8
const CHIP =
	"inline-flex max-w-[220px] items-center gap-1.5 rounded-md border bg-card px-2 py-0.5 text-xs hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"

const stripChip = (h: H, target: StripTarget, onClick: Message) =>
	target.kind === "service"
		? h.a
				.class(CHIP)
				.attr("href", hrefOf(AppRoute.Service({ serviceName: target.name, search: {} })))
				.key(target.id)
				.children(ServiceLabel(h, { serviceName: target.name }))
		: Pressable(h, { className: cn(CHIP, "text-muted-foreground") })
				.key(target.id)
				.on("click", onClick)
				.children(
					Icon(h, KIND_ICON.get(target.kind) ?? "GlobeIcon", { size: 12 }),
					TruncatedText(h, { text: target.name }),
				)

/** The busiest downstream targets as one row of chips; quiet while empty. */
const talksToBody = (h: H, model: Detail) => {
	const targets = AsyncData.getOrElse(AsyncData.map(model.dependencies, stripTargets), () => [])
	if (targets.length === 0) return null
	const visible = targets.slice(0, STRIP_LIMIT)
	const hiddenCount = Num.subtract(targets.length, visible.length)
	const onViewAll = Message.ClickedTab({ tab: "dependencies" })
	return HStack(h, { wrap: true, className: "gap-x-2 gap-y-1.5" }).children(
		Arr.map(visible, (target) => stripChip(h, target, onViewAll)),
		hiddenCount > 0 ? [MoreChipsButton(h, hiddenCount).on("click", onViewAll)] : [],
	)
}

const footprintSection = (
	h: H,
	title: string,
	action: View.Content<Message> | undefined,
	body: View.Content<Message> | null,
) =>
	body === null
		? null
		: VStack(h, { gap: "2.5", className: "px-4 py-3" })
				.key(title)
				.children(
					HStack(h, { gap: "2", justify: "between" }).children(
						Eyebrow(h, {}, [title]),
						action === undefined ? [] : [action],
					),
					body,
				)

/**
 * Where the service runs, what it calls and what it sends: one quiet card under the triage
 * panels, since none of it says whether the service is healthy. Nothing while all three are empty.
 */
export const footprintPanel = (h: H, model: Detail, envFilterActive: boolean) => {
	const scope = envFilterActive ? allEnvironments(h) : undefined
	const sections = Arr.filter(
		[
			footprintSection(h, "Declared in Alchemy", undefined, declaredBody(h, model)),
			footprintSection(h, "Runs on", scope, runsOnBody(h, model)),
			footprintSection(
				h,
				"Talks to",
				viewAllButton(h, Message.ClickedTab({ tab: "dependencies" })),
				talksToBody(h, model),
			),
			footprintSection(h, "Ingest this window", scope, usageBody(h, model)),
		],
		(section) => section !== null,
	)
	if (sections.length === 0) return null
	const isWaiting =
		AsyncData.isRefreshing(model.usage) ||
		AsyncData.isRefreshing(model.dependencies) ||
		AsyncData.isRefreshing(model.runtimes) ||
		AsyncData.isRefreshing(model.workloads)
	return sectionCard(h, { title: "Footprint", className: refreshingClass(isWaiting) }, [
		DividedList(h, { as: "div", bordered: false }).children(sections),
	])
}
