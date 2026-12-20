/** The inventory page: every feature in one table, grouped by tier, for one window. */
import { Delta } from "@maple/views/kit/Delta"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Number as Num, Order } from "effect"
import type { FeatureSummary, InventoryView, WindowDays } from "../model"
import { type Child, type H, renderDocument } from "./document"
import {
	AREA_LABEL,
	formatAgo,
	formatCount,
	formatDay,
	formatIso,
	formatShare,
	TIERS,
	type TierMeta,
} from "./format"
import { Dash, Notice, ReachBar, Shell, Sparkline, Stat, StatRow, Title, WindowToggle } from "./parts"
import { Cell, DataTable, GroupRow, heads, NumCell, Row, RowLink } from "./table"

const COLUMNS = 7

export const featureHref = (key: string, window: WindowDays): string =>
	`/feature/${encodeURIComponent(key)}?window=${window}`

const byOrgsDesc = (window: WindowDays) =>
	Order.mapInput(Order.flip(Order.Number), (feature: FeatureSummary) => feature.windows[window].orgs)

/** Features grouped in page tier order, each group sorted by orgs in the window, most first. */
export const groupByTier = (
	features: ReadonlyArray<FeatureSummary>,
	window: WindowDays,
): ReadonlyArray<{ readonly meta: TierMeta; readonly features: ReadonlyArray<FeatureSummary> }> =>
	Arr.map(TIERS, (meta) => ({
		meta,
		features: Arr.sort(
			Arr.filter(features, (feature) => feature.tier === meta.tier),
			byOrgsDesc(window),
		),
	}))

const FeatureCell = (h: H, feature: FeatureSummary, window: WindowDays) =>
	Cell(
		h,
		[
			RowLink(h, featureHref(feature.def.key, window), "block text-sm font-medium leading-5", [
				feature.def.label,
			]),
			Typography(h, { size: "xs", tone: "muted", as: "div" })
				.class("mt-1 leading-4")
				.children(`${AREA_LABEL[feature.def.area]} · ${feature.def.measures}`),
			feature.dataThrough !== null &&
				Typography(h, { size: "xs", tone: "subtle", as: "div" })
					.attrs({ "data-backfilling": "true", title: formatIso(feature.dataThrough) })
					.class("mt-0.5 leading-4")
					.children(`Backfilling, data through ${formatDay(feature.dataThrough)}`),
		],
		"min-w-56",
	)

const OrgsCell = (h: H, feature: FeatureSummary, window: WindowDays) => {
	const stats = feature.windows[window]
	return NumCell(h, [
		h.div.class("flex items-baseline justify-end gap-2").children(
			h.span.class("text-sm font-medium").children(formatCount(stats.orgs)),
			h.span.class("w-10 text-left text-2xs").children(
				stats.prevOrgs === null
					? []
					: Delta(h, {
							ratio: Num.subtract(stats.orgs, stats.prevOrgs),
							format: formatCount,
							flatThreshold: 0.5,
							muteWorse: false,
							comparedWith: `the ${window} days before`,
						}),
			),
		),
	])
}

const EverCell = (h: H, feature: FeatureSummary) =>
	NumCell(h, [
		feature.ever === null
			? Dash(h)
			: h.div
					.class("flex items-baseline justify-end gap-2")
					.children(
						h.span.children(formatCount(feature.ever.orgs)),
						h.span
							.class("w-14 text-left text-2xs text-foreground-subtle")
							.children(
								feature.ever.first30d > 0 ? `+${formatCount(feature.ever.first30d)} new` : "",
							),
					),
	])

const FeatureRow = (h: H, feature: FeatureSummary, window: WindowDays, activeOrgs: number) => {
	const stats = feature.windows[window]
	return Row(
		h,
		feature.def.key,
		[
			FeatureCell(h, feature, window),
			OrgsCell(h, feature, window),
			Cell(h, [ReachBar(h, { orgs: stats.orgs, activeOrgs })]),
			NumCell(h, [
				h.span.children(formatCount(stats.repeatOrgs)),
				h.span
					.class("ml-1.5 inline-block w-8 text-left text-2xs text-foreground-subtle")
					.children(stats.orgs > 0 ? formatShare(stats.repeatOrgs, stats.orgs) : ""),
			]),
			NumCell(h, [formatCount(stats.payingOrgs)]),
			Cell(
				h,
				[
					Sparkline(
						h,
						feature.weekly,
						`${feature.def.label}: orgs per week, last ${feature.weekly.length} weeks`,
					),
				],
				"py-1.5!",
			),
			EverCell(h, feature),
		],
		true,
	)
}

const InventoryTable = (h: H, view: InventoryView, window: WindowDays) => {
	const activeOrgs = view.activeOrgs[window]
	const groups = Arr.filter(groupByTier(view.features, window), (group) => group.features.length > 0)
	return DataTable(h, {
		label: "Feature usage",
		head: heads(h, [
			["Feature", "left"],
			["Orgs", "right"],
			["Reach", "left"],
			["Came back", "right"],
			["Paying", "right"],
			["12 weeks", "left"],
			["Ever set up", "right"],
		]),
		rows: Arr.flatMap(groups, (group): ReadonlyArray<Child> => [
			GroupRow(h, { colSpan: COLUMNS, key: `tier-${group.meta.tier}` }, [
				h.span
					.class("flex items-baseline gap-2 text-xs")
					.attr("data-tier", group.meta.tier)
					.children(
						h.span.class("font-medium text-foreground").children(group.meta.label),
						h.span
							.class("tabular-nums text-foreground-subtle")
							.children(String(group.features.length)),
						h.span.class("text-muted-foreground").children(group.meta.rule),
					),
			]),
			...Arr.map(group.features, (feature) => FeatureRow(h, feature, window, activeOrgs)),
		]),
	})
}

const updatedText = (view: InventoryView): string | null => {
	const run = view.collector.lastRun
	const at = run?.finishedAt ?? view.collector.collectedThrough
	if (run?.status === "running") return "Collecting now"
	return at === null || at === undefined ? null : `Updated ${formatAgo(at, view.generatedAt)}`
}

const updatedAt = (view: InventoryView): number | null =>
	view.collector.lastRun?.finishedAt ?? view.collector.collectedThrough

/** Newest data older than this means the hourly collect has stopped, not just one slow source. */
export const STALE_AFTER_MS = 10_800_000

const isStale = (view: InventoryView): boolean =>
	view.collector.newestThrough !== null &&
	Num.subtract(view.generatedAt, view.collector.newestThrough) > STALE_AFTER_MS

const NeverCollected = (h: H, running: boolean) =>
	h.div
		.class("flex flex-col items-center gap-1 rounded-md border border-border px-6 py-16 text-center")
		.children(
			h.p.class("font-display text-base font-semibold").children("No usage collected yet"),
			h.p
				.class("max-w-sm font-prose text-sm text-muted-foreground text-balance")
				.children(
					running
						? "The first collect is running. Backfilling 90 days takes a few hours; this page fills in as it goes."
						: "Nothing has been collected yet. The collector runs every hour.",
				),
		)

const Footer = (h: H) =>
	h.p
		.class("max-w-3xl font-prose text-xs leading-5 text-muted-foreground")
		.children(
			"An org uses a feature when it shows up in that feature's source: warehouse rows, dashboard visits, API writes, MCP and AI calls, or Postgres rows. Active orgs sent any data in the window. Came back means active on 3 or more days. Paying comes from server plan events, which start on 2026-10-07, so orgs that subscribed before then are missing. Maple's own org is excluded.",
		)

export const InventoryBody = (h: H, view: InventoryView, window: WindowDays): Child => {
	const updated = updatedText(view)
	const at = updatedAt(view)
	const run = view.collector.lastRun
	const isEmpty = view.collector.collectedThrough === null
	return Shell(h, [
		h.header.class("flex flex-wrap items-center justify-between gap-3").children(
			Title(h, "Feature usage"),
			h.div.class("flex items-center gap-3").children(
				updated !== null &&
					h.span
						.attrs({
							class: "text-xs text-muted-foreground",
							title: at === null ? undefined : formatIso(at),
						})
						.children(updated),
				WindowToggle(h, { path: "/", current: window }),
			),
		),
		isStale(view) &&
			view.collector.newestThrough !== null &&
			Notice(h, {
				tone: "warning",
				children: [
					h.span.class("font-medium").children("Data is stale. "),
					h.span
						.class("text-muted-foreground")
						.children(
							`The newest collected hour is from ${formatAgo(view.collector.newestThrough, view.generatedAt)}; the hourly collect is not keeping up.`,
						),
				],
			}),
		run?.status === "error" &&
			Notice(h, {
				tone: "warning",
				children: [
					h.span.class("font-medium").children("Last collect failed. "),
					h.span.class("text-muted-foreground").children(run.error ?? "No error message."),
				],
			}),
		isEmpty
			? NeverCollected(h, run?.status === "running")
			: h.div.class("flex flex-col gap-4").children(
					StatRow(h, [
						Stat(h, {
							label: `Active orgs, ${window}d`,
							value: formatCount(view.activeOrgs[window]),
						}),
						Stat(h, { label: "Paying orgs (plan events)", value: formatCount(view.payingOrgs) }),
						Stat(h, { label: "Features tracked", value: formatCount(view.features.length) }),
					]),
					InventoryTable(h, view, window),
					Footer(h),
				),
	])
}

export const renderInventoryPage = (
	view: InventoryView,
	options: { readonly window: WindowDays },
): Effect.Effect<string> => renderDocument("Feature usage", (h) => InventoryBody(h, view, options.window))
