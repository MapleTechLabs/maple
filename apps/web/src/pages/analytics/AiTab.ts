import {
	CARD_PRODUCTS,
	rankReferrals,
	sparkBucketSeconds,
	summarizeCrawls,
	summarizeReferrals,
	totalReferrals,
} from "./ai-traffic-model"
import { DEFAULT_TRAFFIC, hasActiveFilters } from "./model/filters"
import { EMPTY_VALUE, formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { Number as Num, Option, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { docsUrl } from "../../kit/docs"
import { StatRail, StatRailItem } from "../../kit/StatRail"
import { AnalyticsMessage as Message, type FilterKey } from "./messages"
import type { AiCrawlers } from "./rows"
import type { Model } from "./Parts"
import { CRAWLED_PAGES_LIMIT, filtersOf } from "./reads"
import { type BreakdownCard, breakdownPanel } from "./Breakdown"
import { aiEmpty, aiProductCard, contentFormats, crawlerTable, plural, rankingTable } from "./AiParts"
import { analyticsPanel, CARD_SURFACE, DIALOG_SURFACE } from "./AnalyticsPanel"
import { favicon } from "./RowIcons"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { SectionHeading } from "@/kit/SectionHeading"
import { Delta } from "@maple/views/kit/Delta"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"

type H = Html.H<Message>

const VISITOR_ONLY_FILTERS: ReadonlyArray<FilterKey> = [
	"referrerHost",
	"country",
	"deviceType",
	"browserName",
	"osName",
	"language",
	"utmSource",
	"utmMedium",
	"utmCampaign",
	"visitorType",
	"eventName",
]

const dataOf = <A>(slot: { readonly data: AsyncData.AsyncData<A, unknown> }): A | undefined =>
	Option.getOrUndefined(AsyncData.getData(slot.data))

/** The crawled-pages card (one dimension), shared with the expand dialog. */
export const crawledPagesCard = (model: Model, crawlers: AiCrawlers): BreakdownCard => {
	const isMultiSite = new Set(Arr.map(crawlers.pages, (page) => page.host)).size > 1
	return {
		id: "ai-pages",
		dimensions: [
			{
				tab: "Pages read by AI crawlers",
				limit: CRAWLED_PAGES_LIMIT,
				rows: Arr.map(crawlers.pages, (page) => ({
					name: page.path,
					count: page.requests,
					secondary: page.host,
					...(isMultiSite && { host: page.host }),
				})),
				filterKey: "pagePath",
				noun: "page",
				nounPlural: "pages",
				countLabel: "Fetches",
				...(isMultiSite && {
					renderIcon: (h: H, row: { readonly secondary?: string }) =>
						favicon(h, model, row.secondary ?? ""),
				}),
			},
		],
	}
}

const noAiTraffic = (h: H) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "FaceRobotIcon")),
			EmptyTitle(h).children("No AI traffic yet"),
			EmptyDescription(h).children(
				"See visits sent by ChatGPT, Claude and other assistants, and which pages AI crawlers read. Visits come from the Maple browser SDK, crawler fetches from your server's traces.",
			),
		),
		EmptyContent(h).children(
			EmptyActions(h).children(
				DocsLink(h, docsUrl("browserSdk"), "Setup guide"),
				DocsLink(h, docsUrl("webAnalytics")),
			),
		),
	)

const NO_CRAWLS = (h: H): ReadonlyArray<View.Content<Message> | string> => [
	"AI crawlers fetch pages without running JavaScript, so the browser SDK never sees them. They are counted from your server's traces: HTTP server spans whose ",
	InlineCode(h).children("user_agent.original"),
	" names GPTBot, ClaudeBot, PerplexityBot or another AI fetcher.",
	HStack(h, { align: "stretch", justify: "center", as: "span", className: "mt-2" }).children(
		DocsLink(h, docsUrl("traces")),
	),
]

export const AiTab = (h: H, model: Model, timeZone: string) => {
	const window = model.window
	if (window === null) return Skeleton(h, { className: "h-64 w-full" })
	const filters = filtersOf(model.search)
	const bucketSeconds = sparkBucketSeconds(window.startTime, window.endTime)
	const referralPoints = dataOf(model.aiReferrals)
	const referrals = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(referralPoints), (referralPoints) =>
			summarizeReferrals(referralPoints, { ...window, bucketSeconds }),
		),
	)
	const previousPoints = dataOf(model.previousAiReferrals)
	const previousTotals = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(previousPoints), totalReferrals),
	)
	const crawlers = dataOf(model.aiCrawlers)
	const crawls = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(crawlers), (crawlers) => summarizeCrawls(crawlers.crawlers)),
	)
	const isVisitorFiltered =
		Arr.some(VISITOR_ONLY_FILTERS, (key) => filters[key] !== undefined) ||
		(filters.traffic !== undefined && filters.traffic !== DEFAULT_TRAFFIC)
	const isNoAiTraffic =
		referrals !== undefined &&
		crawlers !== undefined &&
		Arr.every([...referrals.values()], (summary) => summary.visits === 0) &&
		Arr.every(crawlers.crawlers, (row) => row.requests === 0)
	if (isNoAiTraffic && !hasActiveFilters(filters)) return noAiTraffic(h)
	const clock = { nowMs: model.nowMs, timeZone }
	return h.div.class("space-y-6").children(
		aiKpis(h, model, referrals, previousTotals, crawlers),
		AsyncData.matchData(model.aiReferrals.data, {
			onEmpty: () =>
				h.div
					.class("grid gap-3 @min-[560px]/page:grid-cols-2 @min-[880px]/page:grid-cols-3")
					.children(Arr.map(CARD_PRODUCTS, () => Skeleton(h, { className: "h-[148px] w-full" }))),
			onFailure: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load AI referrals",
					onRetry: Message.ClickedRetryAiReferrals(),
				}),
			onData: () =>
				h.div
					.class("grid gap-3 @min-[560px]/page:grid-cols-2 @min-[880px]/page:grid-cols-3")
					.children(
						Arr.map(CARD_PRODUCTS, (product) =>
							aiProductCard(
								h,
								product,
								referrals?.get(product.id),
								crawls?.get(product.id),
								crawls !== undefined,
								clock,
							),
						),
					),
		}),
		h.div.class("grid items-start gap-4 @min-[880px]/page:grid-cols-2").children(
			referrals !== undefined
				? rankingPanel(h, rankReferrals(referrals, previousTotals))
				: // The cards above already show this read's failure.
					AsyncData.isFailure(model.aiReferrals.data)
					? null
					: Skeleton(h, { className: "h-64 w-full" }),
			AsyncData.matchData(model.aiCrawlers.data, {
				onEmpty: () => Skeleton(h, { className: "h-64 w-full" }),
				onFailure: (failure) =>
					ErrorState(h, {
						failure,
						title: "Couldn't load AI crawlers",
						onRetry: Message.ClickedRetryAiCrawlers(),
					}),
				onData: (data) => crawlersPanel(h, data, clock),
			}),
		),
		h.section.class("space-y-3").children(
			SectionHeading(h, {
				title: "What AI crawlers read",
				hint: isVisitorFiltered ? "Crawls follow the site and page filters only" : undefined,
			}),
			AsyncData.matchData(model.aiCrawlers.data, {
				onEmpty: () => [Skeleton(h, { className: "h-32 w-full" })],
				// The crawlers panel above already shows this read's failure.
				onFailure: () => [],
				onData: (data) => [
					contentFormats(h, data.formats),
					data.pages.length === 0
						? analyticsPanel(h, { title: "Pages read by AI crawlers" }, [
								aiEmpty(h, ["No page was served to an AI crawler in this window"]),
							])
						: (breakdownPanel(h, model, crawledPagesCard(model, data), {
								selectedOf: (key) => (key === "pagePath" ? filters.pagePath : undefined),
								isWaiting: false,
							}) ?? h.div),
				],
			}),
		),
	)
}

const rankingPanel = (h: H, ranks: ReturnType<typeof rankReferrals>) => {
	const options = { title: "Share of AI visits", hint: "Change in share since the previous period" }
	return ranks.length === 0
		? analyticsPanel(h, options, [
				aiEmpty(h, [
					"No visits from AI assistants in this window. When someone follows a link from ChatGPT, Perplexity, Claude or another assistant, it shows up here.",
				]),
			])
		: analyticsPanel(h, {
				...options,
				expand: {
					id: "ai-ranking",
					count: plural(ranks.length, "assistant", "assistants"),
					table: rankingTable(h, ranks, CARD_SURFACE),
				},
			})
}

const crawlersPanel = (h: H, data: AiCrawlers, clock: Readonly<{ nowMs: number; timeZone: string }>) => {
	const requests = Arr.reduce(data.crawlers, 0, (sum, row) => Num.sum(sum, row.requests))
	const failed = Arr.reduce(data.crawlers, 0, (sum, row) => Num.sum(sum, row.failedRequests))
	const options = {
		title: "AI crawlers",
		hint: "Pages served to each crawler. Error responses are not counted as reads.",
	}
	if (data.crawlers.length === 0) return analyticsPanel(h, options, [aiEmpty(h, NO_CRAWLS(h))])
	return analyticsPanel(h, {
		...options,
		...(failed > 0 && {
			aside: h.span
				.attr(
					"title",
					"User agents are easy to spoof: scanners borrow crawler names and mostly get 404s.",
				)
				.children(
					formatPercent(Num.divideUnsafe(failed, Num.ReducerMax.combine(requests, 1))),
					" of fetches failed",
				),
		}),
		expand: {
			id: "ai-crawlers",
			count: plural(data.crawlers.length, "crawler", "crawlers"),
			table: crawlerTable(h, data.crawlers, CARD_SURFACE, clock),
		},
	})
}

/** The ranking or crawler table at dialog width, for the expand dialog. */
export const aiDialogTable = (
	h: H,
	model: Model,
	id: string,
	timeZone: string,
): Readonly<{ title: string; hint: string; table: View.Content<Message> }> | null => {
	const window = model.window
	const points = dataOf(model.aiReferrals)
	const crawlers = dataOf(model.aiCrawlers)
	if (id === "ai-ranking" && window !== null && points !== undefined) {
		const bucketSeconds = sparkBucketSeconds(window.startTime, window.endTime)
		const previous = dataOf(model.previousAiReferrals)
		const ranks = rankReferrals(
			summarizeReferrals(points, { ...window, bucketSeconds }),
			Option.getOrUndefined(Option.map(Option.fromUndefinedOr(previous), totalReferrals)),
		)
		return {
			title: "Share of AI visits",
			hint: "Change in share since the previous period",
			table: rankingTable(h, ranks, DIALOG_SURFACE),
		}
	}
	if (id === "ai-crawlers" && crawlers !== undefined)
		return {
			title: "AI crawlers",
			hint: "Pages served to each crawler. Error responses are not counted as reads.",
			table: crawlerTable(h, crawlers.crawlers, DIALOG_SURFACE, { nowMs: model.nowMs, timeZone }),
		}
	return null
}

const aiKpis = (
	h: H,
	model: Model,
	referrals: ReturnType<typeof summarizeReferrals> | undefined,
	previousTotals: ReadonlyMap<string, number> | undefined,
	crawlers: AiCrawlers | undefined,
) => {
	const summaries = referrals === undefined ? [] : [...referrals.values()]
	const visits = Arr.reduce(summaries, 0, (sum, summary) => Num.sum(sum, summary.visits))
	const products = Arr.filter(summaries, (summary) => summary.visits > 0).length
	const spark = Arr.reduce<(typeof summaries)[number], ReadonlyArray<number>>(
		summaries,
		[],
		(total, summary) => Arr.map(summary.spark, (value, i) => Num.sum(value, total[i] ?? 0)),
	)
	const previousVisits = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(previousTotals), (previousTotals) =>
			Arr.reduce([...previousTotals.values()], 0, (a, b) => Num.sum(a, b)),
		),
	)
	const change =
		previousVisits !== undefined && previousVisits > 0
			? Num.divideUnsafe(Num.subtract(visits, previousVisits), previousVisits)
			: null
	const sessions = dataOf(model.summary)?.sessions
	const fetches =
		crawlers === undefined
			? 0
			: Arr.reduce(crawlers.crawlers, 0, (sum, row) => Num.sum(sum, row.requests))
	const failed =
		crawlers === undefined
			? 0
			: Arr.reduce(crawlers.crawlers, 0, (sum, row) => Num.sum(sum, row.failedRequests))
	const pages =
		crawlers === undefined ? 0 : Arr.reduce(crawlers.formats, 0, (sum, row) => Num.sum(sum, row.pages))
	return StatRail(h, {}).children([
		StatRailItem(h, {
			eyebrow: "AI visits",
			value: referrals === undefined ? EMPTY_VALUE : formatNumber(visits),
			spark,
			delta: change === null ? undefined : Delta(h, { ratio: change }),
			subline:
				referrals === undefined
					? undefined
					: products > 0
						? `from ${products} ${pluralize(products, "assistant")}`
						: "No AI referrals yet",
		}),
		StatRailItem(h, {
			eyebrow: "Share of sessions",
			value:
				referrals !== undefined && sessions !== undefined && sessions > 0
					? formatPercent(Num.divideUnsafe(visits, sessions))
					: EMPTY_VALUE,
			subline: Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(sessions),
					(sessions) => `of ${formatNumber(sessions)} sessions`,
				),
			),
		}),
		StatRailItem(h, {
			eyebrow: "Pages read by AI",
			value: crawlers === undefined ? EMPTY_VALUE : formatNumber(pages),
			subline: crawlers === undefined ? undefined : "Distinct pages served to crawlers",
		}),
		StatRailItem(h, {
			eyebrow: "Crawler fetches",
			value: crawlers === undefined ? EMPTY_VALUE : formatNumber(fetches),
			tone:
				crawlers !== undefined && fetches > 0 && Num.divideUnsafe(failed, fetches) > 0.5
					? "warn"
					: "neutral",
			subline:
				crawlers === undefined
					? undefined
					: failed > 0
						? `${formatNumber(failed)} got an error`
						: "All served",
		}),
	])
}
