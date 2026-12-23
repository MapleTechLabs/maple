import type { View } from "effect/ui"
import { Array as Arr, Number as Num, Option, Order } from "effect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Heading } from "@maple/views/kit/Heading"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import type { Html } from "effect/ui/html"
import { AsyncResult } from "effect/reactivity"
import { formatNumber, formatPercent, countLabel, formatErrorRate } from "@maple/ui/lib/format"
import { sessionLinkWindow } from "@maple/agent-sessions"
import { cn } from "@maple/ui/lib/utils"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { Button } from "@maple/views/kit/Button"
import { Card } from "@maple/views/kit/Card"
import { DragGrip } from "@maple/views/kit/DragGrip"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { styleText } from "@maple/views/kit/style-text"
import { AppRoute, hrefOf } from "../../route"
import { MutedRelativeTime } from "../../kit/RelativeTime"
import type { NativePageContext } from "../../context"
import {
	columnCards,
	columnOf,
	heightKey,
	type Column,
	type SectionId,
	type Idea,
} from "../../data/overview-layout"
import {
	formatMoney,
	formatMoneyChange,
	hasSynced,
	formatDay,
	seriesLabels,
	previousPeriodOf,
} from "../cost/shared/derive"
import { outcomeOf, formatSpan } from "../code-review/model/kit/code-review-format"
import { SOURCE_TITLE } from "../infra/overview/source-names"
import { sourceHref, findingHref } from "../infra/overview/links"
import { HealthBar } from "../infra/overview/SourcesTable"
import { sourceStateOf } from "../infra/overview/derive"
import { OverviewMessage as Msg } from "./messages"
import { loaded, steady, type Home, type HomeModel } from "./home"
import {
	CardMenu,
	QUIET,
	QUIET_SHIFT,
	cardView,
	dragBar,
	DropPreview,
	dropsAfter,
	HandFocus,
	HoldFocus,
	RememberHeights,
	sections,
	TakeFocus,
	UndoSlot,
} from "./Customize"
import { servicesHref, type SliceSearch } from "./Health"
import { RowsSkeleton, StatsSkeleton, TextSkeleton } from "./Skeletons"
import { SOURCE_IDS } from "../infra/overview/sources"
import type { Queries } from "./OperatorOverview"

type H = Html.H<Msg>
/** `0` when there is nothing to divide by. */
const ratio = (part: number, whole: number) => Option.getOrElse(Num.divide(part, whole), () => 0)
type Content = View.Content<Msg>
const muted = typographyClass({ size: "xs", tone: "muted" })
const split = { wrap: true, justify: "between", gap: "2" } as const
const note = (h: H, text: string) => Typography(h, { as: "p", size: "xs", tone: "muted" }).children(text)
const link = (h: H, url: string, label: string) =>
	TextLink(h, { href: url, size: "xs", tone: "primary" }).children(label, " →")
const loading = (h: H) => RowsSkeleton(h, 4)
const failed = (h: H, text = "Couldn't load this section.") =>
	HStack(h, split)
		.attr("data-load-failed", "")
		.children(
			note(h, text),
			Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on("click", Msg.ClickedReload()),
		)
const answer = <A>(
	h: H,
	q: AsyncResult.AsyncResult<A, unknown>,
	body: (data: A) => Content,
	pending: (h: H) => Content = loading,
): Content => (AsyncResult.isSuccess(q) ? body(q.value) : AsyncResult.isFailure(q) ? failed(h) : pending(h))
/** A figure keeps the line its placeholder held, so nothing below moves when it lands. */
const FIGURE_LINE = "h-7 items-center"
const stats = (h: H, items: ReadonlyArray<readonly [string, string]>) =>
	h.div.class("grid grid-cols-3 divide-x").children(
		Arr.map(items, ([title, value]) =>
			h.div
				.key(title)
				.class("min-w-0 px-3 first:pl-0 last:pr-0")
				.children(
					note(h, title),
					StatFigure(h, { value, size: "sm", className: `mt-1 ${FIGURE_LINE}` }),
				),
		),
	)
const row = (
	h: H,
	href: string,
	title: string,
	detail: string,
	value: string,
	sub: Content | null,
	tone = "text-foreground",
) =>
	SelectableRow(h, {
		href,
		isSelected: false,
		className: "flex min-w-0 items-center gap-2 py-2",
	}).children(
		h.div.class("min-w-0 flex-1").children(
			h.div
				.attr("title", title)
				.class("line-clamp-2 text-ui font-medium wrap-anywhere")
				.children(title),
			h.div
				.class("truncate " + muted)
				.attr("title", detail)
				.children(detail),
		),
		Typography(h, {
			as: "div",
			size: "xs",
			numeric: true,
			align: "right",
			className: "shrink-0",
		}).children(h.div.class(cn("font-medium", tone)).children(value), sub),
		Icon(h, "ArrowRightIcon", { size: 12, className: "shrink-0 text-muted-foreground" }),
	)
const list = (h: H, rows: readonly Content[], empty: string) =>
	rows.length === 0 ? note(h, empty) : h.div.class("divide-y").children(rows)

const colors = ["bg-chart-throughput", "bg-chart-p95", "bg-chart-p50", "bg-foreground-subtle"]
/** The daily chart, its axis and its legend, or the provider bars, before the spend answers. */
const spendLoading = (h: H) =>
	h.div
		.attrs({ "aria-busy": "true", class: "space-y-2" })
		.children(Skeleton(h, { className: "h-20" }), TextSkeleton(h, "w-full"), TextSkeleton(h, "w-3/4"))
const costLoading = (h: H) =>
	h.div
		.class("space-y-3")
		.children(
			HStack(h, { className: "h-7" }).children(Skeleton(h, { className: "h-5 w-28" })),
			spendLoading(h),
		)
const cost = (
	h: H,
	view: string,
	costSources: Queries["costSources"],
	costTotals: Queries["totals"],
	spend: Queries["spend"],
	startTime: string | undefined,
) =>
	answer(
		h,
		costSources,
		({ sources }) => {
			if (sources.length === 0)
				return note(h, "Connect a billing source in Cloud cost to see daily spend.")
			if (!hasSynced(sources)) return note(h, "Waiting for the first billing sync.")
			return answer(
				h,
				costTotals,
				({ value: totals }) => {
					const { currency, days, estimatedDays } = totals
					if (!currency) return note(h, "No billed spend in this period.")
					const comparison =
						startTime !== undefined &&
						previousPeriodOf(sources, { startTime }, days, {}) === "synced"
					return h.div.class("space-y-3").children(
						HStack(h, { wrap: true, align: "baseline", gap: "2" }).children(
							StatFigure(h, {
								value: formatMoney(totals.cost, currency),
								size: "sm",
								className: FIGURE_LINE,
							}),
							note(
								h,
								Arr.join(
									Arr.filter(
										[
											currency,
											estimatedDays > 0
												? countLabel(estimatedDays, "estimated day")
												: "",
											totals.currencies.length > 1 ? "Other currencies excluded" : "",
										],
										Boolean,
									),
									" · ",
								),
							),
						),
						answer(
							h,
							spend,
							({ value: series }) => {
								if (
									series.currency !== currency ||
									series.days.length === 0 ||
									series.series.length === 0
								)
									return note(h, "Daily breakdown unavailable.")
								const labels = seriesLabels("provider", series.series)
								if (view === "provider") {
									const spent = Num.sumAll(
										Arr.map(series.series, (s) => Num.max(0, s.total)),
									)
									const providers = Arr.map(series.series, (s, i) => ({
										label: labels[i] ?? s.key,
										total: s.total,
										color: colors[i] ?? "bg-muted",
										share: ratio(Num.max(0, s.total), spent),
									})).sort(
										Order.mapInput(Order.flip(Num.Order), (provider) => provider.total),
									)
									return h.div.class("space-y-3").children(
										Arr.map(providers, (provider) =>
											h.div
												.key(provider.label)
												.class("space-y-1")
												.children(
													HStack(h, split).children(
														h.span
															.class("text-ui font-medium")
															.children(provider.label),
														h.span
															.class(muted)
															.children(
																formatMoney(provider.total, currency),
																" · ",
																formatPercent(provider.share),
															),
													),
													h.div
														.class("h-1.5 overflow-hidden rounded-full bg-muted")
														.children(
															h.div.attrs({
																class: cn(
																	"h-full rounded-full",
																	provider.color,
																),
																style: styleText({
																	width: `${Num.multiply(100, provider.share)}%`,
																}),
															}),
														),
												),
										),
									)
								}
								const sums = Arr.map(series.days, (_, i) =>
									Num.sumAll(Arr.map(series.series, (s) => s.points[i] ?? 0)),
								)
								const peak = Arr.reduce(sums, 0, Num.max)
								const credits = Arr.some(series.series, (s) =>
									Arr.some(s.points, (v) => v < 0),
								)
								return h.div.class("space-y-2").children(
									credits
										? note(h, "Daily chart omitted because the period includes credits.")
										: HStack(h, { align: "end", gap: "1", className: "h-20 border-b" })
												.attrs({
													role: "img",
													"aria-label": "Daily cloud cost by provider",
												})
												.children(
													Arr.map(series.days, (day, i) =>
														h.div
															.key(day)
															.attrs({
																class: cn(
																	"flex h-full flex-1 flex-col-reverse overflow-hidden rounded-t-xs",
																	series.estimatedFrom !== null &&
																		day >= series.estimatedFrom &&
																		"opacity-60",
																),
																title: `${formatDay(day)} · ${formatMoney(sums[i] ?? 0, currency)}`,
															})
															.children(
																Arr.map(series.series, (s, j) =>
																	h.div.key(String(j)).attrs({
																		class: colors[j] ?? "bg-muted",
																		style: styleText({
																			height:
																				peak === 0
																					? "0%"
																					: `${ratio(Num.multiply(100, s.points[i] ?? 0), peak)}%`,
																		}),
																	}),
																),
															),
													),
												),
									HStack(h, { ...split, className: muted }).children(
										h.span.children(formatDay(series.days[0] ?? "")),
										h.span.children(formatDay(series.days.at(-1) ?? "")),
									),
									HStack(h, {
										wrap: true,
										className: "gap-x-4 gap-y-1 text-xs tabular-nums",
									}).children(
										Arr.map(series.series, (s, i) =>
											HStack(h, { as: "span", align: "center", gap: "1.5" })
												.key(String(i))
												.children(
													h.span.class(cn("size-2 rounded-xs", colors[i])),
													labels[i] ?? s.key,
													" ",
													formatMoney(s.total, currency),
												),
										),
									),
								)
							},
							spendLoading,
						),
						// Under the chart, so it waits for the chart's height.
						// Amounts in another currency are left out of both periods, so their difference says nothing.
						AsyncResult.isInitial(spend)
							? null
							: totals.currencies.length > 1
								? note(
										h,
										"Previous period not compared: spend was billed in more than one currency.",
									)
								: comparison
									? note(
											h,
											`${formatMoneyChange(Num.subtract(totals.cost, totals.previousCost), currency)} vs previous ${countLabel(days, "day")}`,
										)
									: note(
											h,
											"Previous period unavailable until billing history is complete.",
										),
					)
				},
				costLoading,
			)
		},
		costLoading,
	)

/** Side by side where the card is wide enough, with no empty lane beside one or two sources. */
const sourceColumns = (count: number) =>
	count === 1
		? undefined
		: count === 2
			? "@2xl/card:grid-cols-2 @2xl/card:gap-x-6"
			: "@2xl/card:grid-cols-3 @2xl/card:gap-x-6"

const infra = (
	h: H,
	view: string,
	sources: Home["infra"],
	probe: NativePageContext["infra"],
	// One per `SOURCE_IDS`, in its order.
	...reads: ReadonlyArray<Queries[(typeof SOURCE_IDS)[number]]>
) => {
	if (sources === null) return loading(h)
	// A lookup or a refresh failed, so the answer that stands is not the whole one.
	const isPartial = probe !== null && probe.presence !== null && !probe.isConfirmed
	const partial = isPartial ? note(h, "Couldn't check every infrastructure source.") : null
	if (sources.length === 0) {
		if (probe?.isPresenceFailed) return note(h, "Couldn't check infrastructure sources.")
		// An empty list remembered from the last visit is not an answer about now.
		if (probe !== null && probe.presence === null) return loading(h)
		return partial ?? note(h, "No infrastructure sources reported in the last hour.")
	}
	const rows = Arr.flatMap(SOURCE_IDS, (id, i) => {
		const read = reads[i]
		return read !== undefined && sources.includes(id) ? [{ id, state: sourceStateOf(read) }] : []
	})
	const isChecking = Arr.some(rows, ({ state }) => state.status === "loading")
	const time = { timePreset: "1h" }
	const findings = Arr.flatMap(rows, ({ state }) =>
		state.status === "ready" ? state.summary.findings : [],
	)
	const rank = { crit: 0, warn: 1, stale: 2 }
	const ranked = findings.sort(Order.mapInput(Num.Order, (f) => rank[f.tone]))
	const finding = (f: (typeof ranked)[number]) =>
		row(
			h,
			findingHref(f.target, time),
			f.title,
			f.detail,
			SOURCE_TITLE[f.source],
			null,
			f.tone === "stale" ? muted : TONE_TEXT[f.tone],
		)
	if (view === "findings") {
		const unchecked = Arr.filter(rows, ({ state }) => state.status === "error")
		// "No findings" only holds for the sources that answered.
		const empty = isChecking
			? loading(h)
			: unchecked.length === 0
				? note(
						h,
						isPartial
							? "No findings from the sources that were checked."
							: "No findings in the last hour.",
					)
				: null
		return h.div.class("space-y-3").children(
			// Findings rank across sources, so they wait for the last one instead of reshuffling.
			ranked.length > 0 && !isChecking
				? h.div.class("divide-y").children(Arr.map(ranked.slice(0, 5), finding))
				: empty,
			unchecked.length === 0
				? null
				: failed(
						h,
						`Couldn't check ${Arr.join(
							Arr.map(unchecked, ({ id }) => SOURCE_TITLE[id]),
							", ",
						)}.`,
					),
			partial,
		)
	}
	const worst = ranked.slice(0, 2)
	return h.div.class("space-y-3").children(
		h.div.class(cn("grid gap-3", sourceColumns(rows.length))).children(
			Arr.map(rows, ({ id, state }) =>
				SelectableRow(h, {
					href: sourceHref(id, time),
					isSelected: false,
					className: "block space-y-1",
				})
					.key(id)
					.children(
						HStack(h, split).children(
							h.span
								.class("text-ui font-medium")
								.children(
									SOURCE_TITLE[id],
									state.status === "ready" ? " · " + state.summary.resources : "",
								),
							state.status === "ready"
								? h.span
										.class(cn("text-xs", TONE_TEXT[state.summary.headlineTone]))
										.children(state.summary.headline)
								: note(h, state.status === "loading" ? "Checking…" : "Couldn't load"),
						),
						state.status === "ready" && state.summary.segments.length > 0
							? HealthBar(h, state.summary.segments)
							: state.status === "loading"
								? h.div
										.class("space-y-1.5")
										.children(SkeletonMeter(h), h.div.class("h-[0.9375rem]"))
								: null,
					),
			),
		),
		worst.length > 0 && !isChecking
			? h.div.class("divide-y border-t").children(Arr.map(worst, finding))
			: null,
		partial,
	)
}

const REVIEW_STATS = ["PRs reviewed", "Reviews", "Issues fixed"]
const REVIEW_ROWS = 3
const reviewLoading = (h: H) =>
	h.div.class("space-y-2").children(StatsSkeleton(h, REVIEW_STATS), RowsSkeleton(h, REVIEW_ROWS))
const review = (
	h: H,
	github: Queries["github"],
	reviewStats: Queries["reviewStats"],
	reviewList: Queries["reviews"],
	nowMs: number,
	timeZone: string,
	canConfigure: boolean,
) => {
	const time = { nowMs, timeZone }
	if (AsyncResult.isFailure(github)) return failed(h)
	const status = loaded(github)
	if (!status) return reviewLoading(h)
	if (!status.connected || !Arr.some(status.repositories, (r) => r.prReviewEnabled))
		return canConfigure
			? link(h, hrefOf(AppRoute.CodeReviewSettings()), "Set up GitHub reviews")
			: note(h, "GitHub reviews are not enabled for this workspace.")
	const current = loaded(reviewStats)?.current
	return h.div.class("space-y-2").children(
		answer(
			h,
			reviewStats,
			({ current: c }) =>
				stats(h, [
					["PRs reviewed", formatNumber(c.pullRequests)],
					["Reviews", formatNumber(c.reviews)],
					["Issues fixed", `${c.resolvedFindings}/${c.findings}`],
				]),
			(h) => StatsSkeleton(h, REVIEW_STATS),
		),
		answer(
			h,
			reviewList,
			({ reviews }) =>
				list(
					h,
					Arr.map(reviews, (r) => {
						const outcome = outcomeOf(r)
						return row(
							h,
							hrefOf(
								AppRoute.CodeReviewPullRequests({
									search: { review: r.id, timePreset: "30d" },
								}),
							),
							r.title ?? "Untitled pull request",
							`${r.repositoryFullName} #${r.number}${r.authorLogin ? " · " + r.authorLogin : ""}`,
							r.criticalFindings > 0 ? `${r.criticalFindings} critical` : outcome.label,
							MutedRelativeTime(h, {
								...time,
								value: r.finishedAt ?? r.createdAt,
								variant: "short",
							}),
							r.criticalFindings > 0 ? TONE_TEXT.crit : outcome.tone,
						)
					}),
					"No pull requests reviewed in the last 30 days.",
				),
			(h) => RowsSkeleton(h, REVIEW_ROWS),
		),
		// Under the rows, whose titles may wrap, so it waits for them.
		current && !AsyncResult.isInitial(reviewList)
			? note(
					h,
					`Avg push to review ${formatSpan(current.avgReviewSeconds)} · ${countLabel(current.mergedPullRequests, "PR")} merged`,
				)
			: null,
	)
}
const web = (h: H, summary: Queries["web"]) =>
	answer(
		h,
		summary,
		(s) =>
			s.sessions === 0
				? note(h, "No web sessions in the last 24 hours.")
				: h.div.class("space-y-4").children(
						stats(h, [
							["Visitors", formatNumber(s.visitors)],
							["Sessions", formatNumber(s.sessions)],
							["Bounce rate", s.bounceRate === null ? "–" : formatPercent(s.bounceRate)],
						]),
						note(
							h,
							`${formatNumber(s.newSessions)} new sessions · ${Num.round(ratio(s.avgDurationMs, 1000), 0)}s average duration`,
						),
						// Visitors and bounce rate only count the sessions that identify a browser.
						s.coverage < 0.98
							? note(
									h,
									`Visitors and bounce rate cover ${formatPercent(s.coverage)} of sessions.`,
								)
							: null,
					),
		(h) =>
			h.div
				.class("space-y-4")
				.children(StatsSkeleton(h, ["Visitors", "Sessions", "Bounce rate"]), TextSkeleton(h, "w-56")),
	)

const agents = (h: H, sessions: Queries["agents"], nowMs: number, timeZone: string) =>
	answer(h, sessions, (rows) =>
		list(
			h,
			Arr.map(rows, (r) =>
				row(
					h,
					hrefOf(AppRoute.AgentSession({ sessionId: r.sessionId, search: sessionLinkWindow(r) })),
					r.firstAgentName || r.sessionId,
					`${formatNumber(r.totalTokens)} tokens · ${countLabel(r.toolErrorCount, "tool error")}`,
					r.cost > 0 ? formatMoney(r.cost, "USD") : "–",
					MutedRelativeTime(h, { nowMs, timeZone, value: r.startTime, variant: "short" }),
				),
			),
			"No agent sessions in the last 24 hours.",
		),
	)

const errors = (h: H, groups: Queries["errors"], nowMs: number, timeZone: string) =>
	answer(h, groups, (rows) =>
		list(
			h,
			Arr.map(rows.slice(0, 4), (r) =>
				row(
					h,
					hrefOf(AppRoute.ErrorIssue({ issueId: r.id, search: { timePreset: "24h" } })),
					r.title,
					r.serviceName,
					countLabel(r.count, "event"),
					MutedRelativeTime(h, { nowMs, timeZone, value: r.lastSeenAt, variant: "short" }),
				),
			),
			"No open error groups in the last 24 hours.",
		),
	)

const deployments = (h: H, latest: Queries["deployments"], nowMs: number, timeZone: string) =>
	answer(h, latest, (rows) =>
		list(
			h,
			Arr.map(rows.slice(0, 4), (d) =>
				row(
					h,
					hrefOf(AppRoute.Deployments({ search: { id: d.id } })),
					Arr.join(d.services, ", ") || d.stack,
					`${d.environment ?? d.stage} · ${d.release ?? d.stack}`,
					d.outcome,
					MutedRelativeTime(h, { nowMs, timeZone, value: d.finished_at, variant: "short" }),
				),
			),
			"No deployments recorded.",
		),
	)

/** The Services card's error rate: one block of the same height with a trend, without one and loading. */
export const errorTrend = (h: H, series: Queries["series"]) => {
	const points = Arr.filter(loaded(series) ?? [], (p) => !p.partial)
	const last = points.at(-1)
	const frame = h.div.class("h-[4.25rem] space-y-1")
	if (last === undefined)
		return frame.children(
			HStack(h, { ...split, className: muted }).children(
				h.span.children("Error rate"),
				AsyncResult.isInitial(series) ? null : h.span.children("No trend in this window"),
			),
			AsyncResult.isInitial(series) ? Skeleton(h, { className: "h-12" }) : null,
		)
	return frame.children(
		HStack(h, { ...split, className: muted }).children(
			h.span.children("Error rate"),
			h.span.children(`${formatErrorRate(last.errorRate)} latest complete interval`),
		),
		Sparkline(h, {
			chartId: "overview-errors",
			values: Arr.map(points, (p) => p.errorRate),
			revision: 0,
			color: "var(--chart-error)",
			className: "h-12 w-full",
			onMessage: () => Msg.CompletedMountLinkedCursor(),
		}),
	)
}

/** Every suggestion the page could make now, the one it would lead with first. */
const ideasFor = (home: Home, q: Queries, context: NativePageContext): ReadonlyArray<Idea> => {
	const { suggestions, dismissed } = home.state.layout
	if (!home.ready || !suggestions) return []
	const totals = loaded(q.totals)?.value
	const forCard = (id: SectionId): ReadonlyArray<Idea> => {
		if (
			id === "cost" &&
			context.overviewViewer?.budgets &&
			totals &&
			totals.cost > 0 &&
			totals.currencies.length === 1 &&
			loaded(q.budgets)?.budgets.length === 0 &&
			!dismissed.includes("budget")
		)
			return ["budget"]
		if (
			id === "reviews" &&
			context.overviewViewer?.reviews &&
			(loaded(q.reviewStats)?.current.mergedPullRequests ?? 0) > 0 &&
			loaded(q.reviewSettings)?.settings.defaults?.postMergeCheck === false &&
			!dismissed.includes("postMerge")
		)
			return ["postMerge"]
		return []
	}
	const map: ReadonlyArray<Idea> =
		home.order.includes("services") && (loaded(q.snapshot)?.length ?? 0) > 1 && !dismissed.includes("map")
			? ["map"]
			: []
	return [...Arr.flatMap(home.order, forCard), ...map]
}
const ideas = {
	budget: ["cost", "No cloud budget set.", "Preview budget alerts"],
	postMerge: [
		"reviews",
		"Post-deploy checks are off by default in this workspace.",
		"Preview post-deploy checks",
	],
	map: ["services", "Follow calls between your services.", "Explore the service map"],
} as const
const preview = (h: H, idea: Idea, q: Queries, model: HomeModel, slice: SliceSearch) => {
	const totals = loaded(q.totals)?.value
	const limit = totals ? ratio(Num.multiply(totals.cost, model.budgetPercent), 100) : 0
	const content =
		idea === "budget" && totals
			? h.div.class("space-y-3").children(
					note(
						h,
						"Try a limit against the spend shown here. This example uses a warning at 80% and a critical alert at 100%.",
					),
					HStack(h, { gap: "2", wrap: true }).children(
						Button(h, { variant: "outline", size: "sm", isDisabled: model.budgetPercent <= 50 }, [
							"−",
						])
							.attr("aria-label", "Lower example limit")
							.on(
								"click",
								Msg.ChangedBudgetPercent({ percent: Num.subtract(model.budgetPercent, 5) }),
							),
						"Example limit · " + formatMoney(limit, totals.currency),
						Button(
							h,
							{ variant: "outline", size: "sm", isDisabled: model.budgetPercent >= 200 },
							["+"],
						)
							.attr("aria-label", "Raise example limit")
							.on(
								"click",
								Msg.ChangedBudgetPercent({ percent: Num.sum(model.budgetPercent, 5) }),
							),
					),
					h.p
						.attr("aria-live", "polite")
						.children(
							`${formatPercent(ratio(totals.cost, limit))} spent · ${totals.cost >= limit ? "Critical" : totals.cost >= Num.multiply(limit, 0.8) ? "Warning" : "Below warning threshold"}`,
						),
					link(h, hrefOf(AppRoute.CostBudgetNew({ search: {} })), "Configure a budget"),
				)
			: idea === "postMerge"
				? h.div
						.class("space-y-3")
						.children(
							note(
								h,
								"An hour after a reviewed pull request deploys, Maple can compare the operations it changed and post the result on GitHub. Repository overrides still apply.",
							),
							link(h, hrefOf(AppRoute.CodeReviewSettings()), "Review settings"),
						)
				: h.div.class("space-y-3").children(
						note(h, "Open the map around a service to investigate its dependencies."),
						Arr.map((loaded(q.snapshot) ?? []).slice(0, 3), (s) =>
							h.div.children(
								link(
									h,
									hrefOf(
										AppRoute.ServiceMap({
											search: {
												...slice,
												environment: s.environment,
												focusService: s.serviceName,
												focusHops: 1,
											},
										}),
									),
									s.serviceName,
								),
							),
						),
					)
	// The link that opened it is gone, so the preview takes the focus and Tab goes on into it.
	return h.div
		.attrs({ class: "space-y-3 border-t pt-3 outline-none", tabindex: "-1", role: "group" })
		.attr("aria-label", "Preview")
		.onMount(HoldFocus({}))
		.children(
			content,
			Button(h, { size: "sm", variant: "outline" }, ["Close preview"]).on(
				"click",
				Msg.PreviewedIdea({ idea: null }),
			),
		)
}
const suggestion = (h: H, idea: Idea, isReturned: boolean) => {
	const open = TextLinkButton(h, { size: "xs", tone: "primary", className: "shrink-0 py-1" })
		.children(ideas[idea][2], " →")
		.on("click", Msg.PreviewedIdea({ idea }))
	return (
		HStack(h, {
			align: "center",
			justify: "between",
			gap: "2",
			className: "shrink-0 border-t pt-2",
		})
			// Dismissed while focused, it hands the focus to its card's menu.
			.onMount(HandFocus({ to: `${sections[ideas[idea][0]][0]} options` }))
			.children(
				// Closing the preview brings the focus back to the link that opened it.
				HStack(h, { wrap: true, shrink: true, className: "min-w-0 gap-x-2" }).children(
					Typography(h, { size: "xs", tone: "muted" }).children(ideas[idea][1]),
					isReturned ? open.onMount(TakeFocus({})) : open,
				),
				Button(h, { variant: "ghost", size: "sm", className: "size-7 shrink-0 p-0" }, [
					Icon(h, "XmarkIcon", { size: 14 }),
				])
					.attr("aria-label", "Dismiss suggestion")
					.on("click", Msg.DismissedIdea({ idea })),
			)
	)
}

/** What a dragged card carries: only this page's cards accept it. */
const CARD = "application/x-maple-overview-card"
/**
 * Each card's least height on a first visit, sized to its own rows, so the answer moves nothing below
 * it. Later visits reserve the height it ended at (`RememberHeights`), which leaves no blank space.
 */
const FRAME = {
	services: "min-h-[26rem]",
	cost: "min-h-[22rem]",
	infra: "min-h-[24rem] @4xl/page:min-h-[17rem]",
	reviews: "min-h-[22rem]",
	errors: "min-h-[17rem]",
	agents: "min-h-[17rem]",
	deployments: "min-h-[17rem]",
	web: "min-h-[13rem]",
} as const satisfies Record<Exclude<SectionId, "telemetry">, string>

/**
 * Last visit's height (`--reserved`): the least the card stands at, and exactly it while an answer is
 * out, since a skeleton can be taller than what replaces it. An answer being refreshed is not cut.
 */
const RESERVED =
	"min-h-(--reserved) has-[[aria-busy=true]:not([data-refreshing])]:h-(--reserved) has-[[aria-busy=true]:not([data-refreshing])]:overflow-hidden"
/** The wide column takes two thirds and each column ends where its cards do. */
const BOTH_COLUMNS =
	"grid min-w-0 grid-cols-1 items-start gap-3 @4xl/page:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]"
/** With nothing in the other column there is no rail: its cards pair up, and an odd last one is wide. */
const ONE_COLUMN =
	"grid min-w-0 grid-cols-1 gap-3 @3xl/page:grid-cols-2 @3xl/page:[&>:last-child:nth-child(odd)]:col-span-2"
/** The rail is flat: hairlines between its sections, and no card around them. */
const RAIL = "min-w-0 divide-y"
const RAIL_SECTION = "relative text-sm"

/** Two health cards and two rail sections, the suggested layout's usual shape, while the order is unknown. */
const placeholder = (h: H) => {
	const blank = (key: string) => [Skeleton(h, { className: "h-5 w-32" }).key(key), loading(h)]
	// Its own key: the cards replace it, where reusing its elements would count as moving them.
	return h.div
		.key("placeholder")
		.attr("aria-busy", "true")
		.class(BOTH_COLUMNS)
		.children(
			VStack(h, { gap: "3", className: "min-w-0" }).children(
				Card(h, cn("min-w-0 gap-3 p-4", FRAME.services)).children(...blank("services")),
				Card(h, cn("min-w-0 gap-3 p-4", FRAME.infra)).children(...blank("infra")),
			),
			h.div
				.class(RAIL)
				.children(
					VStack(h, { gap: "3", className: cn(RAIL_SECTION, "p-4", FRAME.cost) }).children(
						...blank("cost"),
					),
					VStack(h, { gap: "3", className: cn(RAIL_SECTION, "p-4", FRAME.reviews) }).children(
						...blank("reviews"),
					),
				),
		)
}

export const Sections = (
	h: H,
	home: Home,
	model: HomeModel,
	q: Queries,
	context: NativePageContext,
	nowMs: number,
	slice: SliceSearch,
	costStart: string | undefined,
	/** Something above or in place of the cards is still undecided, so none is drawn yet. */
	isHeld: boolean,
	services: (sort: string, rows: number) => Content,
	telemetry: () => Content,
) => {
	const { timeZone } = context
	if (home.key !== null && (isHeld || !home.isRanked)) return placeholder(h)
	const layout = home.state.layout
	const open = ideasFor(home, q, context)
	// An open preview stays while it still applies, even when a read that lands would lead with another.
	const idea = model.snoozed
		? null
		: model.preview !== null && open.includes(model.preview)
			? model.preview
			: // A closed preview's link is where the focus goes back to, so it stays the one shown.
				model.returned !== null && open.includes(model.returned)
				? model.returned
				: (open[0] ?? null)
	const links = {
		services: [servicesHref(slice), Arr.join(slice.environments ?? [], ", ") || "All environments"],
		cost: [hrefOf(AppRoute.Cost({ search: { groupBy: "provider", timePreset: "2w" } })), "Last 2 weeks"],
		reviews: [hrefOf(AppRoute.CodeReview({ search: { timePreset: "30d" } })), "Last 30 days"],
		infra: [hrefOf(AppRoute.Infra({ search: { timePreset: "1h" } })), "Last hour"],
		agents: [hrefOf(AppRoute.AgentSessions({ search: {} })), "Latest · 24h"],
		web: [hrefOf(AppRoute.Analytics({ search: { timePreset: "24h" } })), "Last 24h"],
		errors: [hrefOf(AppRoute.Errors({ search: {} })), "Last 24h"],
		deployments: [hrefOf(AppRoute.Deployments({ search: {} })), "Latest"],
	} as const satisfies Record<Exclude<SectionId, "telemetry">, readonly [string, string]>
	const body = (id: Exclude<SectionId, "telemetry">) => {
		switch (id) {
			case "services":
				// The service map suggestion takes the fifth row's place, known before anything loads.
				return services(
					cardView(home, id),
					layout.suggestions && !layout.dismissed.includes("map") ? 4 : 5,
				)
			case "cost":
				return h.lazy(
					cost,
					cardView(home, id),
					steady(q.costSources),
					steady(q.totals),
					steady(q.spend),
					costStart,
				)
			case "infra":
				return h.lazy(
					infra,
					cardView(home, id),
					home.infra,
					context.infra,
					...Arr.map(SOURCE_IDS, (source) => steady(q[source])),
				)
			case "reviews":
				return h.lazy(
					review,
					steady(q.github),
					steady(q.reviewStats),
					steady(q.reviews),
					nowMs,
					timeZone,
					context.overviewViewer?.reviews === true,
				)
			case "web":
				return h.lazy(web, steady(q.web))
			case "agents":
				return h.lazy(agents, steady(q.agents), nowMs, timeZone)
			case "errors":
				return h.lazy(errors, steady(q.errors), nowMs, timeZone)
			case "deployments":
				return h.lazy(deployments, steady(q.deployments), nowMs, timeZone)
		}
	}
	/**
	 * The header is the drag handle; the grip beside the title also takes the arrow keys. A card alone
	 * in its column has nowhere to go, so it gets neither.
	 */
	const head = (id: SectionId) => {
		const [title, icon] = sections[id]
		const canMove = columnCards(home.order, id).length > 1
		const isArrived = model.arrived === id
		const link = id === "telemetry" ? null : links[id]
		const glyph = Icon(h, icon, { size: 16, className: "shrink-0 text-muted-foreground" })
		const grip = DragGrip(h, {
			label: `Reorder ${title}`,
			onMove: (offset) => Msg.EditedSection({ id, action: offset === -1 ? "earlier" : "later" }),
			// A mouse finds it in the gutter beside the title, so the title lines up with the card.
			className: cn(
				"flex size-6 items-center justify-center pointer-coarse:size-11 pointer-fine:absolute pointer-fine:top-1/2 pointer-fine:-left-4 pointer-fine:w-4 pointer-fine:-translate-y-1/2",
				id !== "telemetry" && "pointer-coarse:-ml-1.5",
				QUIET,
			),
		})
		// Telemetry has no card padding to absorb the pull, which would cover its touch targets.
		const row = HStack(h, {
			gap: "2",
			className: cn("relative -my-1 min-w-0 shrink-0", id === "telemetry" && "pointer-coarse:my-0"),
		})
		const heading = Heading(h, { level: 2, variant: "subsection", className: "min-w-0 truncate" })
		return (
			canMove
				? row
						.draggable({ [CARD]: id }, { effectAllowed: "move" })
						.on("dragstart", () => Msg.StartedCardDrag({ id }))
						.on("dragend", () => Msg.EndedCardDrag())
				: row
		).children(
			canMove && (isArrived ? grip.onMount(TakeFocus({})) : grip),
			(isArrived && !canMove
				? heading.attr("tabindex", "-1").onMount(TakeFocus({}))
				: heading
			).children(
				link
					? TextLink(h, {
							href: link[0],
							tone: "inherit",
							isPrimaryOnHover: true,
							className: "max-w-full gap-2",
						})
							// Without this the browser drags the link, not the card.
							.attr("draggable", "false")
							.children(
								glyph,
								Typography(h, { as: "span", truncate: true }).children(title),
								Icon(h, "ArrowRightIcon", {
									size: 12,
									className: "shrink-0 text-muted-foreground",
								}),
							)
					: HStack(h, { as: "span", gap: "2" }).children(glyph, title),
			),
			// Fills the row, so a label that changes leaves the menu and its box in place.
			HStack(h, { gap: "1", grow: true, justify: "end", className: "whitespace-nowrap" }).children(
				h.span
					.key(link?.[1] ?? "totals")
					.class(cn(muted, "mr-1 hidden @3xs/card:inline", QUIET_SHIFT))
					.children(link?.[1] ?? "Totals across all environments"),
				CardMenu(h, home, id),
			),
		)
	}
	/** `isRail`: the section keeps its header, menu and grip and gives up the card around it. */
	const tile = (id: SectionId, isRail: boolean) => {
		// Telemetry is a row of cards of its own, so it gets the header without a card around it.
		if (id === "telemetry")
			return VStack(h, {
				as: "section",
				gap: "4",
				className: "group/card @container/card min-w-0",
			}).children(head(id), telemetry())
		const tip = idea && ideas[idea][0] === id ? idea : null
		const isPreviewing = tip !== null && model.preview === tip
		const card = heightKey(
			id,
			id === "services" || id === "cost" || id === "infra" ? cardView(home, id) : null,
		)
		const height = home.state.heights?.[card]
		const className = cn(
			"group/card @container/card h-full min-w-0 gap-3 p-4 tabular-nums",
			height === undefined ? FRAME[id] : RESERVED,
		)
		const surface = (
			isRail ? VStack(h, { gap: "3", className: cn(RAIL_SECTION, className) }) : Card(h, className)
		).attr("data-overview-card", card)
		return (
			height === undefined ? surface : surface.attr("style", styleText({ "--reserved": `${height}px` }))
		).children(
			head(id),
			h.div
				.attrs({ "data-card-body": "", class: "min-w-0 flex-auto" })
				.children(h.div.children(body(id))),
			tip === null
				? null
				: isPreviewing
					? preview(h, tip, q, model, slice)
					: suggestion(h, tip, model.returned === tip),
		)
	}
	const removed = model.removed
	const undo = (id: SectionId | null) =>
		// A new key per removal mounts a new Undo, which takes the focus again.
		h.div.key(`undo-${model.undoVersion}`).class("min-w-0").children(UndoSlot(h, id))
	const slot = (id: SectionId, isRail: boolean) => {
		const drop = model.dragging !== null && model.dragging !== id ? model.drop : null
		return h.div
			.key(id)
			.class(cn("relative min-w-0", model.dragging === id && "opacity-50"))
			.dropTarget({ accepts: [CARD], dropEffect: "move" })
			.on("dragover", (box) => Msg.DraggedOverCard({ id, after: dropsAfter(box) }))
			.on("dragleave", () => Msg.LeftCard({ id }))
			.on("drop", () => Msg.DroppedCard({ target: id }))
			.children(tile(id, isRail), drop?.id === id ? h.div.class(dragBar(drop.after, isRail)) : null)
	}
	/** A column's cards in the page's order, with Undo where a removed one was. */
	const column = (name: Column) => {
		const cards = Arr.filter(home.order, (id) => columnOf(id) === name)
		if (removed === null || removed.id === null || columnOf(removed.id) !== name)
			return { size: cards.length, draw: (isRail: boolean) => Arr.map(cards, (id) => slot(id, isRail)) }
		const removedId = removed.id
		// `index` counts the whole order; the cards before it in this column are the ones above Undo.
		const above = Arr.filter(home.order.slice(0, removed.index), (id) => columnOf(id) === name).length
		return {
			size: Num.increment(cards.length),
			draw: (isRail: boolean) => [
				...Arr.map(cards.slice(0, above), (id) => slot(id, isRail)),
				undo(removedId),
				...Arr.map(cards.slice(above), (id) => slot(id, isRail)),
			],
		}
	}
	const main = column("main")
	const side = column("side")
	const full = column("full")
	const stack = VStack(h, { gap: "3", className: "min-w-0" })
	const grid = home.key === null ? stack : stack.onMount(RememberHeights({ storageKey: home.key }))
	return h.div
		.key("sections")
		.class("min-w-0")
		.children(
			h.div.attrs({ "aria-live": "polite", class: "sr-only" }).children(model.announcement),
			// A preview whose suggestion stopped applying is forgotten, or it would reopen and take the focus.
			home.ready && model.preview !== null && !open.includes(model.preview)
				? h.span.key("lost-preview").attr("hidden", "").onMount(DropPreview({}))
				: null,
			grid.children(
				// A whole-layout undo is a row of its own; a card's keeps the card's place.
				removed !== null && removed.id === null ? undo(null) : null,
				main.size > 0 && side.size > 0
					? h.div
							.key("columns")
							.class(BOTH_COLUMNS)
							.children(
								VStack(h, { gap: "3", className: "min-w-0" })
									.key("main")
									.children(main.draw(false)),
								h.div.key("side").class(RAIL).children(side.draw(true)),
							)
					: main.size > 0 || side.size > 0
						? h.div
								.key("one-column")
								.class(ONE_COLUMN)
								.children([...main.draw(false), ...side.draw(false)])
						: null,
				full.size > 0
					? VStack(h, { gap: "3", className: "min-w-0 pt-3" })
							.key("full")
							.children(full.draw(false))
					: null,
			),
		)
}
