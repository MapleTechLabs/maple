// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount, type View } from "effect/ui"
import { Array as Arr } from "effect"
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
import { Icon } from "@maple/views/kit/Icon"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { styleText } from "@maple/views/kit/style-text"
import { AppRoute, hrefOf } from "../../route"
import { MutedRelativeTime } from "../../kit/RelativeTime"
import type { NativePageContext } from "../../context"
import type { SectionId, Idea } from "../../data/overview-layout"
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
import { sections, WidgetControls } from "./Customize"
import { WidgetGrip } from "../dashboards/kit/tile-shell"
import { MeasureViewGrid } from "../dashboards/view/grid-dom"
import { WidgetGrid } from "../dashboards/view/WidgetGrid"
import { personalGrid, previewLayout } from "./grid"
import { servicesHref, type SliceSearch } from "./Health"
import type { Queries } from "./OperatorOverview"

type H = Html.H<Msg>
type Content = View.Content<Msg>
const muted = typographyClass({ size: "xs", tone: "muted" })
const split = { wrap: true, justify: "between", gap: "2" } as const
const note = (h: H, text: string) => Typography(h, { as: "p", size: "xs", tone: "muted" }).children(text)
const link = (h: H, url: string, label: string) =>
	TextLink(h, { href: url, size: "xs", tone: "primary" }).children(label, " →")
const loading = (h: H) => SkeletonList(h, { rows: 3, rowClassName: "h-8", gap: "3" })
const failed = (h: H) =>
	HStack(h, split).children(
		note(h, "Couldn't load this section."),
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
const cost = (h: H, q: Queries, startTime: string | undefined) =>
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
					const sums = Arr.map(series.days, (_, i) =>
						Arr.reduce(series.series, 0, (sum, s) => sum + (s.points[i] ?? 0)),
					)
					const peak = Math.max(0, ...sums)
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
																		: `${(100 * (s.points[i] ?? 0)) / peak}%`,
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
				comparison
					? note(
							h,
							`${formatMoneyChange(totals.cost - totals.previousCost, currency)} vs previous ${countLabel(days, "day")}`,
						)
					: note(h, "Previous period unavailable until billing history is complete."),
			)
		})
	})

const infra = (h: H, home: Home, q: Queries, context: NativePageContext) => {
	if (home.infra === null) return loading(h)
	if (home.infra.length === 0)
		return context.infra?.isPresenceFailed
			? note(h, "Couldn't check infrastructure sources.")
			: note(h, "No infrastructure sources reported in the last hour.")
	const rows = Arr.map(home.infra, (id) => ({ id, state: sourceStateOf(q[id]) }))
	const time = { timePreset: "1h" }
	const findings = Arr.flatMap(rows, ({ state }) =>
		state.status === "ready" ? state.summary.findings : [],
	)
	const rank = { crit: 0, warn: 1, stale: 2 }
	const worst = findings.sort((a, b) => rank[a.tone] - rank[b.tone]).slice(0, 2)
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
		worst.length > 0
			? h.div
					.class("divide-y border-t")
					.children(
						Arr.map(worst, (f) =>
							row(
								h,
								findingHref(f.target, time),
								f.title,
								f.detail,
								SOURCE_TITLE[f.source],
								null,
								f.tone === "stale" ? muted : TONE_TEXT[f.tone],
							),
						),
					)
			: null,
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
								`${formatNumber(s.newSessions)} new sessions · ${Math.round(s.avgDurationMs / 1000)}s average duration`,
							),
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

const ideaFor = (home: Home, q: Queries, context: NativePageContext): Idea | null => {
	const { suggestions, dismissed } = home.state.layout
	if (!home.ready || !suggestions) return null
	const totals = loaded(q.totals)?.value
	for (const id of home.order) {
		if (
			id === "cost" &&
			context.overviewViewer?.budgets &&
			totals &&
			totals.cost > 0 &&
			totals.currencies.length === 1 &&
			loaded(q.budgets)?.budgets.length === 0 &&
			!dismissed.includes("budget")
		)
			return "budget"
		if (
			id === "reviews" &&
			context.overviewViewer?.reviews &&
			(loaded(q.reviewStats)?.current.mergedPullRequests ?? 0) > 0 &&
			loaded(q.reviewSettings)?.settings.defaults?.postMergeCheck === false &&
			!dismissed.includes("postMerge")
		)
			return "postMerge"
	}
	if (
		home.order.includes("services") &&
		(loaded(q.snapshot)?.length ?? 0) > 1 &&
		!dismissed.includes("map")
	)
		return "map"
	return null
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
	const limit = totals ? (totals.cost * model.budgetPercent) / 100 : 0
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
							.on("click", Msg.ChangedBudgetPercent({ percent: model.budgetPercent - 5 })),
						"Example limit · " + formatMoney(limit, totals.currency),
						Button(
							h,
							{ variant: "outline", size: "sm", isDisabled: model.budgetPercent >= 200 },
							["+"],
						)
							.attr("aria-label", "Raise example limit")
							.on("click", Msg.ChangedBudgetPercent({ percent: model.budgetPercent + 5 })),
					),
					h.p
						.attr("aria-live", "polite")
						.children(
							`${formatPercent(totals.cost / limit)} spent · ${totals.cost >= limit ? "Critical" : totals.cost >= limit * 0.8 ? "Warning" : "Below warning threshold"}`,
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
	return h.div
		.class("space-y-3 border-t pt-3")
		.children(
			content,
			Button(h, { size: "sm", variant: "outline" }, ["Close preview"]).on(
				"click",
				Msg.PreviewedIdea({ idea: null }),
			),
		)
}
const suggestion = (h: H, idea: Idea) =>
	HStack(h, { align: "center", justify: "between", gap: "2", className: "mt-auto border-t pt-2" }).children(
		h.div.children(
			note(h, ideas[idea][1]),
			TextLinkButton(h, { size: "xs", tone: "primary", className: "py-1" })
				.children(ideas[idea][2], " →")
				.on("click", Msg.PreviewedIdea({ idea })),
		),
		Button(h, { variant: "ghost", size: "sm", className: "size-8 p-0" }, [
			Icon(h, "XmarkIcon", { size: 14 }),
		])
			.attr("aria-label", "Dismiss suggestion")
			.on("click", Msg.DismissedIdea({ idea })),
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
	services: () => Content,
	telemetry: () => Content,
) => {
	const time = { nowMs, timeZone: context.timeZone }
	if (home.key !== null && !home.ready) return loading(h)
	const idea = model.snoozed ? null : ideaFor(home, q, context)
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
				return services()
			case "cost":
				return cost(h, q, costStart)
			case "infra":
				return infra(h, home, q, context)
			case "reviews":
				return review(h, q, time, context.overviewViewer?.reviews === true)
			default:
				return more(h, id, q, time)
		}
	}
	const editing = model.draft !== null
	const grid = personalGrid(home, model.gridWidth)
	const wide = grid.tier.canonical
	const positioned = wide && (editing || home.state.layout.boxes !== undefined)
	const tile = (id: SectionId) => {
		if (id === "telemetry" && !positioned && !editing)
			return h.section
				.class("min-w-0 space-y-3")
				.children(
					Heading(h, { level: 2, variant: "subsection" }).children(
						"Telemetry · totals across all environments",
					),
					telemetry(),
				)
		const [title, icon] = sections[id]
		const link = id === "telemetry" ? null : links[id]
		const tip = idea && ideas[idea][0] === id ? idea : null
		const glyph = Icon(h, icon, { size: 16, className: "shrink-0 text-muted-foreground" })
		return Card(h, cn("h-full min-w-0 gap-3 p-4 tabular-nums", positioned && "overflow-hidden")).children(
			HStack(h, { ...split, className: "shrink-0" }).children(
				HStack(h, { gap: "2", shrink: true }).children(
					editing && wide ? WidgetGrip(h, title) : null,
					Heading(h, { level: 2, variant: "subsection" }).children(
						editing || !link
							? HStack(h, { as: "span", gap: "2" }).children(glyph, title)
							: TextLink(h, {
									href: link[0],
									tone: "inherit",
									isPrimaryOnHover: true,
									className: "gap-2",
								}).children(
									glyph,
									title,
									Icon(h, "ArrowRightIcon", {
										size: 12,
										className: "text-muted-foreground",
									}),
								),
					),
				),
				editing
					? WidgetControls(h, home, id, wide)
					: h.span.class(muted).children(link?.[1] ?? "Totals across all environments"),
			),
			VStack(h, {
				gap: "3",
				className: cn("min-w-0 flex-1", positioned && "min-h-0 overflow-auto [&>*]:shrink-0"),
			})
				.attrs({ inert: editing ? "" : undefined })
				.children(
					id === "telemetry" ? telemetry() : body(id),
					tip === null
						? null
						: model.preview === tip
							? preview(h, tip, q, model, slice)
							: suggestion(h, tip),
				),
		)
	}
	return h.div
		.class("group/canvas min-w-0")
		.onMount(MeasureViewGrid().pipe(Mount.map((width) => Msg.MeasuredHomeGrid({ width }))))
		.children(
			positioned
				? WidgetGrid<Msg, never, { readonly id: SectionId }>(
						h,
						{
							isEditing: editing,
							shown: previewLayout(model, grid),
							gesture: model.gesture,
							keyboardMove: model.keyboardMove,
							gridAnnouncement: model.gridAnnouncement,
							onHandle: (event) => Msg.HomeGridInput({ event }),
							tile: (w) => tile(w.id),
						},
						grid,
					)
				: h.div
						.class(
							cn(
								"grid min-w-0 grid-cols-1 gap-3",
								wide && "grid-cols-2",
								model.gridWidth === 0 && "lg:grid-cols-2",
							),
						)
						.children(
							Arr.map(home.order, (id, i) => {
								const next = home.order[i + 1]
								const unpaired =
									(i - home.order.lastIndexOf("telemetry", i)) % 2 === 1 &&
									(next === undefined || next === "telemetry")
								return h.div
									.key(id)
									.class(cn("min-w-0", (id === "telemetry" || unpaired) && "col-span-full"))
									.children(tile(id))
							}),
						),
		)
}
