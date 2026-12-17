// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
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
import { Skeleton, SkeletonBlock, SkeletonList } from "@maple/views/kit/Skeleton"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { styleText } from "@maple/views/kit/style-text"
import { AppRoute, hrefOf } from "../../route"
import { MutedRelativeTime } from "../../kit/RelativeTime"
import type { NativePageContext } from "../../context"
import { slotOf, spansOf, type SectionId, type Idea } from "../../data/overview-layout"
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
import { loaded, type Home, type HomeModel } from "./home"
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
	sections,
	TakeFocus,
	UndoSlot,
} from "./Customize"
import { servicesHref, type SliceSearch } from "./Health"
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
const loading = (h: H) => SkeletonList(h, { rows: 3, rowClassName: "h-8", gap: "3" })
const failed = (h: H, text = "Couldn't load this section.") =>
	HStack(h, split).children(
		note(h, text),
		Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on("click", Msg.ClickedReload()),
	)
const answer = <A>(h: H, q: AsyncResult.AsyncResult<A, unknown>, body: (data: A) => Content): Content =>
	AsyncResult.isSuccess(q) ? body(q.value) : AsyncResult.isFailure(q) ? failed(h) : loading(h)
const stats = (h: H, items: ReadonlyArray<readonly [string, string]>) =>
	h.div
		.class("grid grid-cols-3 divide-x")
		.children(
			Arr.map(items, ([title, value]) =>
				h.div
					.key(title)
					.class("min-w-0 px-3 first:pl-0 last:pr-0")
					.children(
						note(h, title),
						h.div.class("mt-1 text-lg font-medium tracking-tight tabular-nums").children(value),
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
		className: "flex min-w-0 items-center justify-between gap-2 py-2",
	}).children(
		h.div.class("min-w-0").children(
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
const cost = (h: H, q: Queries, startTime: string | undefined, view: string) =>
	answer(h, q.costSources, ({ sources }) => {
		if (sources.length === 0) return note(h, "Connect a billing source in Cloud cost to see daily spend.")
		if (!hasSynced(sources)) return note(h, "Waiting for the first billing sync.")
		return answer(h, q.totals, ({ value: totals }) => {
			const { currency, days, estimatedDays } = totals
			if (!currency) return note(h, "No billed spend in this period.")
			const comparison =
				startTime !== undefined && previousPeriodOf(sources, { startTime }, days, {}) === "synced"
			return h.div.class("space-y-3").children(
				HStack(h, { wrap: true, align: "baseline", gap: "2" }).children(
					h.strong
						.class("text-xl font-medium tracking-tight tabular-nums")
						.children(formatMoney(totals.cost, currency)),
					note(
						h,
						Arr.join(
							Arr.filter(
								[
									currency,
									estimatedDays > 0 ? countLabel(estimatedDays, "estimated day") : "",
									totals.currencies.length > 1 ? "Other currencies excluded" : "",
								],
								Boolean,
							),
							" · ",
						),
					),
				),
				answer(h, q.spend, ({ value: series }) => {
					if (
						series.currency !== currency ||
						series.days.length === 0 ||
						series.series.length === 0
					)
						return note(h, "Daily breakdown unavailable.")
					const labels = seriesLabels("provider", series.series)
					if (view === "provider") {
						const spent = Num.sumAll(Arr.map(series.series, (s) => Num.max(0, s.total)))
						const providers = Arr.map(series.series, (s, i) => ({
							label: labels[i] ?? s.key,
							total: s.total,
							color: colors[i] ?? "bg-muted",
							share: ratio(Num.max(0, s.total), spent),
						})).sort(Order.mapInput(Order.flip(Num.Order), (provider) => provider.total))
						return h.div.class("space-y-3").children(
							Arr.map(providers, (provider) =>
								h.div
									.key(provider.label)
									.class("space-y-1")
									.children(
										HStack(h, split).children(
											h.span.class("text-ui font-medium").children(provider.label),
											h.span
												.class(muted)
												.children(
													formatMoney(provider.total, currency),
													" · ",
													formatPercent(provider.share),
												),
										),
										h.div.class("h-1.5 overflow-hidden rounded-full bg-muted").children(
											h.div.attrs({
												class: cn("h-full rounded-full", provider.color),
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
					const credits = Arr.some(series.series, (s) => Arr.some(s.points, (v) => v < 0))
					return h.div.class("space-y-2").children(
						credits
							? note(h, "Daily chart omitted because the period includes credits.")
							: HStack(h, { align: "end", gap: "1", className: "h-20 border-b" })
									.attrs({ role: "img", "aria-label": "Daily cloud cost by provider" })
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
						HStack(h, { wrap: true, className: "gap-x-4 gap-y-1 text-xs tabular-nums" }).children(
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
				}),
				// Amounts in another currency are left out of both periods, so their difference says nothing.
				totals.currencies.length > 1
					? note(h, "Previous period not compared: spend was billed in more than one currency.")
					: comparison
						? note(
								h,
								`${formatMoneyChange(Num.subtract(totals.cost, totals.previousCost), currency)} vs previous ${countLabel(days, "day")}`,
							)
						: note(h, "Previous period unavailable until billing history is complete."),
			)
		})
	})

const infra = (h: H, home: Home, q: Queries, context: NativePageContext, view: string) => {
	if (home.infra === null) return loading(h)
	const probe = context.infra
	// A lookup or a refresh failed, so the answer that stands is not the whole one.
	const isPartial = probe !== null && probe.presence !== null && !probe.isConfirmed
	const partial = isPartial ? note(h, "Couldn't check every infrastructure source.") : null
	if (home.infra.length === 0) {
		if (probe?.isPresenceFailed) return note(h, "Couldn't check infrastructure sources.")
		// An empty list remembered from the last visit is not an answer about now.
		if (probe !== null && probe.presence === null) return loading(h)
		return partial ?? note(h, "No infrastructure sources reported in the last hour.")
	}
	const rows = Arr.map(home.infra, (id) => ({ id, state: sourceStateOf(q[id]) }))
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
		const empty = Arr.some(rows, ({ state }) => state.status === "loading")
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
			ranked.length > 0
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
		Arr.map(rows, ({ id, state }) =>
			SelectableRow(h, { href: sourceHref(id, time), isSelected: false, className: "block space-y-1" })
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
						: null,
				),
		),
		worst.length > 0 ? h.div.class("divide-y border-t").children(Arr.map(worst, finding)) : null,
		partial,
	)
}

const review = (h: H, q: Queries, time: Time, canConfigure: boolean) => {
	if (AsyncResult.isFailure(q.github)) return failed(h)
	const status = loaded(q.github)
	if (!status) return loading(h)
	if (!status.connected || !Arr.some(status.repositories, (r) => r.prReviewEnabled))
		return canConfigure
			? link(h, hrefOf(AppRoute.CodeReviewSettings()), "Set up GitHub reviews")
			: note(h, "GitHub reviews are not enabled for this workspace.")
	const current = loaded(q.reviewStats)?.current
	return h.div.class("space-y-2").children(
		answer(h, q.reviewStats, ({ current: c }) =>
			stats(h, [
				["PRs reviewed", formatNumber(c.pullRequests)],
				["Reviews", formatNumber(c.reviews)],
				["Issues fixed", `${c.resolvedFindings}/${c.findings}`],
			]),
		),
		answer(h, q.reviews, ({ reviews }) =>
			list(
				h,
				Arr.map(reviews, (r) => {
					const outcome = outcomeOf(r)
					return row(
						h,
						hrefOf(
							AppRoute.CodeReviewPullRequests({ search: { review: r.id, timePreset: "30d" } }),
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
		),
		current
			? note(
					h,
					`Avg push to review ${formatSpan(current.avgReviewSeconds)} · ${countLabel(current.mergedPullRequests, "PR")} merged`,
				)
			: null,
	)
}
type Time = { nowMs: number; timeZone: string }
const more = (h: H, key: "web" | "agents" | "deployments" | "errors", q: Queries, time: Time) => {
	switch (key) {
		case "web":
			return answer(h, q.web, (s) =>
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
			)
		case "agents":
			return answer(h, q.agents, (rows) =>
				list(
					h,
					Arr.map(rows, (r) =>
						row(
							h,
							hrefOf(
								AppRoute.AgentSession({
									sessionId: r.sessionId,
									search: sessionLinkWindow(r),
								}),
							),
							r.firstAgentName || r.sessionId,
							`${formatNumber(r.totalTokens)} tokens · ${countLabel(r.toolErrorCount, "tool error")}`,
							r.cost > 0 ? formatMoney(r.cost, "USD") : "–",
							MutedRelativeTime(h, { ...time, value: r.startTime, variant: "short" }),
						),
					),
					"No agent sessions in the last 24 hours.",
				),
			)
		case "errors":
			return answer(h, q.errors, (rows) =>
				list(
					h,
					Arr.map(rows.slice(0, 4), (r) =>
						row(
							h,
							hrefOf(AppRoute.ErrorIssue({ issueId: r.id, search: { timePreset: "24h" } })),
							r.title,
							r.serviceName,
							countLabel(r.count, "event"),
							MutedRelativeTime(h, { ...time, value: r.lastSeenAt, variant: "short" }),
						),
					),
					"No open error groups in the last 24 hours.",
				),
			)
		case "deployments":
			return answer(h, q.deployments, (rows) =>
				list(
					h,
					Arr.map(rows.slice(0, 4), (d) =>
						row(
							h,
							hrefOf(AppRoute.Deployments({ search: { id: d.id } })),
							Arr.join(d.services, ", ") || d.stack,
							`${d.environment ?? d.stage} · ${d.release ?? d.stack}`,
							d.outcome,
							MutedRelativeTime(h, { ...time, value: d.finished_at, variant: "short" }),
						),
					),
					"No deployments recorded.",
				),
			)
	}
}

export const errorTrend = (h: H, q: Queries) => {
	const points = Arr.filter(loaded(q.series) ?? [], (p) => !p.partial)
	if (points.length === 0) return null
	const last = points.at(-1)
	return h.div.class("space-y-1").children(
		HStack(h, { ...split, className: muted }).children(
			h.span.children("Error rate"),
			last ? h.span.children(`${formatErrorRate(last.errorRate)} latest complete interval`) : null,
		),
		Sparkline(h, {
			chartId: "overview-errors",
			values: Arr.map(points, (p) => p.errorRate),
			revision: 0,
			color: "var(--chart-error)",
			className: "h-12 w-full",
			animatesEntrance: false,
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
	const open = TextLinkButton(h, { size: "xs", tone: "primary", className: "py-1" })
		.children(ideas[idea][2], " →")
		.on("click", Msg.PreviewedIdea({ idea }))
	return (
		HStack(h, {
			align: "center",
			justify: "between",
			gap: "2",
			className: "mt-auto border-t pt-2",
		})
			// Dismissed while focused, it hands the focus to its card's menu.
			.onMount(HandFocus({ to: `${sections[ideas[idea][0]][0]} options` }))
			.children(
				// Closing the preview brings the focus back to the link that opened it.
				h.div.children(note(h, ideas[idea][1]), isReturned ? open.onMount(TakeFocus({})) : open),
				Button(h, { variant: "ghost", size: "sm", className: "size-8 p-0" }, [
					Icon(h, "XmarkIcon", { size: 14 }),
				])
					.attr("aria-label", "Dismiss suggestion")
					.on("click", Msg.DismissedIdea({ idea })),
			)
	)
}

/** What a dragged card carries: only this page's cards accept it. */
const CARD = "application/x-maple-overview-card"
// Twelve columns once the page is wide enough for two cards, and three small ones beyond that.
const spanClass = (mid: number, wide: number) =>
	cn(
		"col-span-12 min-w-0",
		mid === 6 ? "@3xl/page:col-span-6" : "@3xl/page:col-span-12",
		wide === 4
			? "@5xl/page:col-span-4"
			: wide === 6
				? "@5xl/page:col-span-6"
				: wide === 8
					? "@5xl/page:col-span-8"
					: "@5xl/page:col-span-12",
	)

/** Two cards over the telemetry row, the suggested layout's usual shape, while the order is unknown. */
const placeholder = (h: H) =>
	h.div
		.attr("aria-busy", "true")
		.class("grid min-w-0 grid-cols-12 gap-3")
		.children(
			Arr.map(["a", "b"], (key) =>
				Card(h, "col-span-12 min-w-0 gap-3 p-4 @3xl/page:col-span-6")
					.key(key)
					.children(Skeleton(h, { className: "h-5 w-32" }), loading(h)),
			),
			h.div
				.key("telemetry")
				.class("col-span-12")
				.children(SkeletonBlock(h, { height: "48" })),
		)

export const Sections = (
	h: H,
	home: Home,
	model: HomeModel,
	q: Queries,
	context: NativePageContext,
	nowMs: number,
	slice: SliceSearch,
	costStart: string | undefined,
	services: (sort: string, rows: number) => Content,
	telemetry: () => Content,
) => {
	const time = { nowMs, timeZone: context.timeZone }
	if (home.key !== null && !(home.ready && home.isRanked)) return placeholder(h)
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
				// A size changes the card's width only, so the list is as long at every size.
				return services(cardView(home, id), 5)
			case "cost":
				return cost(h, q, costStart, cardView(home, id))
			case "infra":
				return infra(h, home, q, context, cardView(home, id))
			case "reviews":
				return review(h, q, time, context.overviewViewer?.reviews === true)
			default:
				return more(h, id, q, time)
		}
	}
	/** The header is the drag handle; the grip beside the title also takes the arrow keys. */
	const head = (id: SectionId) => {
		const [title, icon] = sections[id]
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
		return HStack(h, {
			gap: "2",
			className: cn("relative -my-1 min-w-0 shrink-0", id === "telemetry" && "pointer-coarse:my-0"),
		})
			.draggable({ [CARD]: id }, { effectAllowed: "move" })
			.on("dragstart", () => Msg.StartedCardDrag({ id }))
			.on("dragend", () => Msg.EndedCardDrag())
			.children(
				model.arrived === id ? grip.onMount(TakeFocus({})) : grip,
				Heading(h, { level: 2, variant: "subsection", className: "min-w-0 truncate" }).children(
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
				HStack(h, { gap: "1", className: "ml-auto shrink-0" }).children(
					h.span
						.class(cn(muted, "mr-1 hidden @sm/card:inline", QUIET_SHIFT))
						.children(link?.[1] ?? "Totals across all environments"),
					CardMenu(h, home, id),
				),
			)
	}
	const tile = (id: SectionId) => {
		// Telemetry is a row of cards of its own, so it gets the header without a card around it.
		if (id === "telemetry")
			return h.section
				.class("group/card @container/card min-w-0 space-y-3")
				.children(head(id), telemetry())
		const tip = idea && ideas[idea][0] === id ? idea : null
		return Card(h, "group/card @container/card h-full min-w-0 gap-3 p-4 tabular-nums").children(
			head(id),
			VStack(h, { gap: "3", className: "min-w-0 flex-1" }).children(
				body(id),
				tip === null
					? null
					: model.preview === tip
						? preview(h, tip, q, model, slice)
						: suggestion(h, tip, model.returned === tip),
			),
		)
	}
	const cards = Arr.map(home.order, (id) => ({ id, isUndo: false, slot: slotOf(layout, id) }))
	const removed = model.removed
	const at = removed === null || removed.id === null ? 0 : Num.min(removed.index, cards.length)
	const items =
		removed === null
			? cards
			: [
					...cards.slice(0, at),
					{
						id: removed.id,
						isUndo: true,
						// A whole-layout undo is a row of its own; a card's keeps the card's place.
						slot:
							removed.id === null
								? { size: "l" as const, isChosen: true }
								: slotOf(removed.previous, removed.id),
					},
					...cards.slice(at),
				]
	const slots = Arr.map(items, (item) => item.slot)
	const mid = spansOf(slots, "mid")
	const wide = spansOf(slots, "wide")
	return h.div.class("min-w-0").children(
		h.div.attrs({ "aria-live": "polite", class: "sr-only" }).children(model.announcement),
		// A preview whose suggestion stopped applying is forgotten, or it would reopen and take the focus.
		home.ready && model.preview !== null && !open.includes(model.preview)
			? h.span.key("lost-preview").attr("hidden", "").onMount(DropPreview({}))
			: null,
		h.div.class("grid min-w-0 grid-cols-12 gap-3").children(
			Arr.map(items, ({ id, isUndo }, i) => {
				const span = spanClass(mid[i] ?? 12, wide[i] ?? 12)
				// A new key per removal mounts a new Undo, which takes the focus again.
				if (isUndo || id === null)
					return h.div.key(`undo-${model.undoVersion}`).class(span).children(UndoSlot(h, id))
				const drop = model.dragging !== null && model.dragging !== id ? model.drop : null
				return h.div
					.key(id)
					.class(cn("relative", span, model.dragging === id && "opacity-50"))
					.dropTarget({ accepts: [CARD], dropEffect: "move" })
					.on("dragover", (box) => Msg.DraggedOverCard({ id, after: dropsAfter(box) }))
					.on("dragleave", () => Msg.LeftCard({ id }))
					.on("drop", () => Msg.DroppedCard({ target: id }))
					.children(tile(id), drop?.id === id ? h.div.class(dragBar(drop.after)) : null)
			}),
		),
	)
}
