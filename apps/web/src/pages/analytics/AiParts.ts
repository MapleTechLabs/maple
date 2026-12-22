import { styleText } from "@maple/views/kit/style-text"
import type { AiCrawlPurpose, AiProduct } from "@maple/domain/ai-traffic"
import {
	type AiCrawlSummary,
	type AiReferralRank,
	type AiReferralSummary,
	productForCrawler,
	purposeForCrawler,
} from "./ai-traffic-model"
import { SPARK_COLOR } from "../../kit/severity-tokens"
import { EMPTY_VALUE, formatNumber, formatPercent, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { type IconName } from "@maple/views/kit/icon.helpers"
import { ColumnHead, DataTable } from "../../kit/DataTable"
import type { AnalyticsMessage as Message } from "./messages"
import { shareBarStyle } from "./Breakdown"
import type { TableSurface } from "./AnalyticsPanel"
import type { AiCrawlers } from "./rows"
import { columnClass } from "@maple/views/kit/column.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "@/kit/RelativeTime"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { MiniBars } from "@maple/views/kit/MiniBars"
import { Panel } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

export const plural = (count: number, one: string, many: string) =>
	`${formatNumber(count)} ${pluralize(count, one, many)}`

const PRODUCT_ICONS = new Map<string, IconName>([
	["chatgpt", "OpenAiIcon"],
	["claude", "ClaudeIcon"],
	["gemini", "GeminiIcon"],
	["perplexity", "PerplexityIcon"],
	["copilot", "MicrosoftColorIcon"],
	["meta", "MetaIcon"],
	["doubao", "ByteDanceIcon"],
	["deepseek", "DeepSeekIcon"],
	["grok", "GrokIcon"],
	["mistral", "MistralIcon"],
	["kimi", "KimiIcon"],
	["amazon", "AmazonIcon"],
	["cohere", "CohereIcon"],
])

const MONO = ["var(--foreground)", "var(--foreground)"] as const

const PRODUCT_COLORS = new Map<string, readonly [string, string]>([
	["chatgpt", ["var(--ai-chatgpt-light)", "var(--ai-chatgpt-dark)"]],
	["claude", ["var(--ai-claude-light)", "var(--ai-claude-dark)"]],
	["gemini", ["var(--ai-gemini-light)", "var(--ai-gemini-dark)"]],
	["perplexity", ["var(--ai-perplexity-light)", "var(--ai-perplexity-dark)"]],
	["copilot", ["var(--ai-copilot-light)", "var(--ai-copilot-dark)"]],
	["meta", ["var(--ai-meta-light)", "var(--ai-meta-dark)"]],
	["doubao", ["var(--ai-doubao-light)", "var(--ai-doubao-dark)"]],
	["deepseek", ["var(--ai-deepseek-light)", "var(--ai-deepseek-dark)"]],
	["grok", MONO],
	["mistral", ["var(--ai-mistral-light)", "var(--ai-mistral-dark)"]],
	["kimi", MONO],
	["amazon", ["var(--ai-amazon-light)", "var(--ai-amazon-dark)"]],
	["cohere", ["var(--ai-cohere-light)", "var(--ai-cohere-dark)"]],
	["duckduckgo", ["var(--ai-duckduckgo-light)", "var(--ai-duckduckgo-dark)"]],
])

const FALLBACK = ["var(--muted-foreground)", "var(--muted-foreground)"] as const

/** The brand mark in its own hue, a light and a dark variant. */
export const aiProductIcon = (h: H, product: string, size = 16, className?: string) => {
	const [light, dark] = PRODUCT_COLORS.get(product) ?? FALLBACK
	return Icon(h, PRODUCT_ICONS.get(product) ?? "ChatBubbleSparkleIcon", {
		size,
		style: { "--ai-brand-light": light, "--ai-brand-dark": dark },
		className: cn(
			"shrink-0 text-(--ai-brand)",
			"[--ai-brand:var(--ai-brand-light)] dark:[--ai-brand:var(--ai-brand-dark)]",
			className,
		),
	})
}

export const aiEmpty = (h: H, children: ReadonlyArray<View.Content<Message> | string>) =>
	EmptyMessage(h, { prose: true, className: "px-6" }).children(children)

const crawlLine = (
	h: H,
	product: AiProduct,
	crawl: AiCrawlSummary | undefined,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
): { text: ReadonlyArray<View.Content<Message> | string>; title?: string } => {
	const top = crawl?.purposes[0]
	if (crawl !== undefined && top !== undefined)
		return {
			text: [
				`Read ${plural(top.pages, "page", "pages")} for ${top.purpose}, `,
				RelativeTime(h, { value: top.lastSeen, ...clock }),
			],
			title: Arr.join(
				Arr.map(
					crawl.purposes,
					(activity) => `${plural(activity.pages, "page", "pages")} for ${activity.purpose}`,
				),
				" · ",
			),
		}
	if (crawl !== undefined && crawl.requests > 0)
		return {
			text: [`${plural(crawl.requests, "fetch", "fetches")}, none served`],
			title: "Every fetch got an error response. Scanners often borrow crawler user agents.",
		}
	if (product.crawlsAs)
		return {
			text: [`Reads pages as ${product.crawlsAs}`],
			title: `${product.label} fetches pages with ${product.crawlsAs}, so its reads cannot be told apart from search indexing.`,
		}
	return { text: ["No crawler fetches"] }
}

const formatRatio = (ratio: number) => (ratio < 10 ? ratio.toFixed(1) : formatNumber(Num.round(ratio, 0)))

export const aiProductCard = (
	h: H,
	product: AiProduct,
	referrals: AiReferralSummary | undefined,
	crawl: AiCrawlSummary | undefined,
	delay: number,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) => {
	const visits = referrals?.visits ?? 0
	const served = crawl === undefined ? 0 : Num.subtract(crawl.requests, crawl.failedRequests)
	const line = crawlLine(h, product, crawl, clock)
	return Panel(h, { className: "px-4 py-3.5 animate-in fade-in slide-in-from-bottom-1 duration-200" })
		.attr("style", styleText({ animationDelay: `${delay}ms`, animationFillMode: "backwards" }))
		.children(
			HStack(h, { gap: "3", justify: "between" }).children(
				HStack(h, { gap: "2", shrink: true }).children(
					aiProductIcon(h, product.id),
					Typography(h, { size: "sm", weight: "medium", truncate: true }).children(product.label),
				),
				visits > 0 && served > 0
					? [
							Typography(h, {
								size: "3xs",
								tone: "subtle",
								numeric: true,
								className: "shrink-0",
							})
								.attr("title", "Crawler fetches the site served, per visit this product sent")
								.children(formatRatio(Num.divideUnsafe(served, visits)), " fetches / visit"),
						]
					: [],
			),
			StatFigure(h, {
				value: formatNumber(visits),
				unit: pluralize(visits, "visit sent", "visits sent"),
				size: "sm",
				className: "mt-3",
			}),
			MiniBars(h, {
				values: referrals?.spark ?? [],
				color: SPARK_COLOR.neutral,
				opacityRamp: true,
				className: cn("mt-3 h-8 w-full", visits === 0 && "opacity-40"),
			}),
			h.div
				.class("mt-3 truncate text-2xs text-muted-foreground")
				.attr("title", !(line.title === undefined) ? line.title : undefined)
				.children(line.text),
		)
}

const shareChange = (h: H, share: number, points: number | null | undefined) => {
	if (points === undefined)
		return Typography(h, { tone: "subtle" })
			.attr("title", "The previous period has not loaded")
			.children(EMPTY_VALUE)
	if (points === null)
		return Typography(h, { tone: "subtle" })
			.attr("title", "No visits from it in the previous period")
			.children("New")
	const before = Num.subtract(share, Num.divideUnsafe(points, 100))
	if (Math.abs(points) < 0.05) return Typography(h, { tone: "subtle" }).children("No change")
	return h.span
		.class(points > 0 ? "text-severity-info" : "text-severity-error")
		.attr(
			"title",
			`${formatPercent(before)} of AI visits in the previous period, ${formatPercent(share)} now`,
		)
		.children(
			h.span.attr("aria-hidden", "true").children(points > 0 ? "↑" : "↓"),
			" from ",
			formatPercent(before),
		)
}

export const rankingTable = (h: H, ranks: ReadonlyArray<AiReferralRank>, surface: TableSurface) =>
	DataTable(
		h,
		{ ariaLabel: "AI referrers", maxHeight: surface.maxHeight, stickySurfaceClass: surface.surfaceClass },
		[
			ColumnHead(h, { label: "#", width: "w-5", align: "right" }),
			ColumnHead(h, { label: "Assistant", width: columnClass({ min: "0" }) }),
			ColumnHead(h, { label: "Visits", width: "w-14", align: "right" }),
			ColumnHead(h, { label: "Share", width: "w-14", align: "right" }),
			ColumnHead(h, {
				label: "Change",
				width: "w-20",
				align: "right",
				hidden: "hidden @min-[360px]/panel:flex",
			}),
		],
		Arr.map(ranks, (rank, index) =>
			HStack(h, { gap: "4", align: "center", className: stripClass("row") })
				.key(rank.product.id)
				.attr("style", styleText(shareBarStyle(rank.share)))
				.children(
					h.span
						.class("w-5 text-right text-2xs tabular-nums text-foreground-subtle")
						.children(String(Num.increment(index))),
					HStack(h, { gap: "2", shrink: true, grow: true, as: "span", className: "w-0" }).children(
						aiProductIcon(h, rank.product.id),
						Typography(h, { size: "xs", tone: "soft", truncate: true }).children(
							rank.product.label,
						),
					),
					h.span
						.class("w-14 text-right text-2xs tabular-nums text-muted-foreground")
						.children(formatNumber(rank.visits)),
					h.span.class("w-14 text-right text-2xs tabular-nums").children(formatPercent(rank.share)),
					h.span
						.class("hidden w-20 justify-end text-3xs tabular-nums @min-[360px]/panel:flex")
						.children(shareChange(h, rank.share, rank.shareDeltaPoints)),
				),
		),
	)

const PURPOSES = {
	training: { color: "var(--chart-tok-reasoning)", description: "Collects pages to train models" },
	search: { color: "var(--chart-tok-input)", description: "Indexes pages for AI search results" },
	answers: { color: "var(--chart-ai-tool)", description: "Fetches a page live to answer a question" },
} satisfies Record<AiCrawlPurpose, { color: string; description: string }>

const purposeBadge = (h: H, purpose: AiCrawlPurpose) => {
	const { color, description } = PURPOSES[purpose]
	return h.span
		.class("rounded-sm px-1.5 py-px text-3xs font-medium")
		.attr("title", description)
		.attr(
			"style",
			styleText({ color, backgroundColor: `color-mix(in oklab, ${color} 12%, transparent)` }),
		)
		.children(purpose)
}

export const crawlerTable = (
	h: H,
	crawlers: AiCrawlers["crawlers"],
	surface: TableSurface,
	clock: Readonly<{ nowMs: number; timeZone: string }>,
) =>
	DataTable(
		h,
		{ ariaLabel: "AI crawlers", maxHeight: surface.maxHeight, stickySurfaceClass: surface.surfaceClass },
		[
			ColumnHead(h, { label: "Crawler", width: columnClass({ min: "0" }) }),
			ColumnHead(h, { label: "Purpose", width: "w-20" }),
			ColumnHead(h, { label: "Pages", width: "w-12", align: "right" }),
			ColumnHead(h, {
				label: "Fetches",
				width: "w-14",
				align: "right",
				hidden: "hidden @min-[380px]/panel:flex",
			}),
			ColumnHead(h, {
				label: "Last seen",
				width: "w-20",
				align: "right",
				hidden: "hidden @min-[460px]/panel:flex",
			}),
		],
		Arr.map(crawlers, (row) => {
			const product = productForCrawler(row.crawler)
			const purpose = purposeForCrawler(row.crawler)
			return HStack(h, { gap: "4", align: "center", className: stripClass("row") })
				.key(row.crawler)
				.children(
					HStack(h, { gap: "2", shrink: true, grow: true, as: "span", className: "w-0" }).children(
						aiProductIcon(h, product?.id ?? ""),
						Typography(h, { size: "xs", tone: "soft", truncate: true }).children(row.crawler),
					),
					HStack(h, { align: "stretch", as: "span", className: "w-20 shrink-0" }).children(
						purpose === undefined ? [] : [purposeBadge(h, purpose)],
					),
					h.span
						.class(
							cn(
								"w-12 text-right text-2xs tabular-nums",
								row.pages === 0 && "text-foreground-subtle",
							),
						)
						.children(formatNumber(row.pages)),
					h.span
						.class(
							"hidden w-14 text-right text-2xs tabular-nums text-muted-foreground @min-[380px]/panel:inline-block",
						)
						.attr(
							"title",
							row.failedRequests > 0
								? `${plural(row.failedRequests, "fetch", "fetches")} got an error response`
								: undefined,
						)
						.children(formatNumber(row.requests)),
					RelativeTime(h, {
						value: row.lastSeen,
						nowMs: clock.nowMs,
						timeZone: clock.timeZone,
						className:
							"hidden w-20 text-right text-2xs text-muted-foreground @min-[460px]/panel:inline-block",
					}),
				)
		}),
	)

const FORMATS: ReadonlyArray<{
	format: "markdown" | "llms" | "html"
	label: string
	description: string
	icon: IconName
}> = [
	{ format: "markdown", label: "Markdown", description: ".md pages", icon: "MarkdownIcon" },
	{
		format: "llms",
		label: "llms.txt",
		description: "llms.txt and llms-full.txt",
		icon: "UnorderedListIcon",
	},
	{ format: "html", label: "HTML", description: "Regular web pages", icon: "FileCodeIcon" },
]

const crawlerMarks = (h: H, crawlers: ReadonlyArray<string>) => {
	const products = [
		...new Map(
			Arr.flatMap(crawlers, (name) => {
				const product = productForCrawler(name)
				return product === undefined ? [] : [[product.id, product] as const]
			}),
		).values(),
	]
	return HStack(h, { gap: "1", as: "span" }).children(
		Arr.map(products.slice(0, 6), (product) =>
			h.span
				.attr("title", product.label)
				.key(product.id)
				.children(aiProductIcon(h, product.id, 12)),
		),
		products.length > 6 ? [h.span("+", String(Num.subtract(products.length, 6)))] : [],
	)
}

/** One card per format, then the other files. */
export const contentFormats = (h: H, formats: AiCrawlers["formats"]) => {
	const byFormat = new Map(Arr.map(formats, (row) => [row.format, row]))
	const other = byFormat.get("other")
	return h.div.class("space-y-2").children(
		h.div.class("grid gap-3 @min-[720px]/page:grid-cols-3").children(
			Arr.map(FORMATS, (entry) => {
				const row = byFormat.get(entry.format)
				const requests = row?.requests ?? 0
				const pages = row?.pages ?? 0
				return Panel(h, { className: "px-4 py-3.5" }).children(
					HStack(h, { gap: "2.5" }).children(
						HStack(h, {
							align: "center",
							justify: "center",
							as: "span",
							className:
								"size-7 shrink-0 rounded-sm border bg-surface-sunken text-muted-foreground",
						}).children(Icon(h, entry.icon, { size: 14 })),
						h.div.class("min-w-0").children(
							Typography(h, {
								size: "sm",
								weight: "medium",
								as: "div",
								className: "leading-tight",
							}).children(entry.label),
							Typography(h, { size: "2xs", tone: "muted", truncate: true, as: "div" }).children(
								entry.description,
							),
						),
					),
					StatFigure(h, {
						value: formatNumber(requests),
						unit: pluralize(requests, "fetch", "fetches"),
						size: "sm",
						className: "mt-3",
					}),
					HStack(h, {
						gap: "1.5",
						align: "center",
						className: "mt-3 min-h-4 text-2xs text-muted-foreground",
					}).children(
						requests === 0
							? ["Not fetched yet"]
							: pages === 0
								? [
										h.span
											.attr(
												"title",
												"Every fetch got an error response. Check that the file exists.",
											)
											.children("Requested, none served"),
									]
								: [
										h.span(plural(pages, "page", "pages"), ", read by"),
										crawlerMarks(h, row?.crawlers ?? []),
									],
					),
				)
			}),
		),
		other !== undefined && other.requests > 0
			? [
					HStack(h, {
						gap: "1.5",
						align: "center",
						className: "px-1 text-2xs text-foreground-subtle",
					}).children(
						Icon(h, "FileIcon", { size: 12 }),
						plural(other.requests, "other fetch", "other fetches"),
						" (images, scripts, feeds and other files)",
					),
				]
			: [],
	)
}
