// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The database page's activity timeline and its top queries from PlanetScale Query Insights. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { errorRateClass, errorRateLevel } from "@maple/ui/lib/error-rate"
import { formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { LatencyValue } from "@maple/views/kit/Values"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { EventEntry, QueryInsights } from "../model/planetscale/data"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SectionHeading } from "../../../kit/SectionHeading"
import { presentEvent } from "./derive"

type Clock = Readonly<{ nowMs: number; timeZone: string }>

const ActivityRow = <M>(h: Html.H<M>, event: EventEntry, clock: Clock, onBranch: (branch: string) => M) => {
	const presentation = presentEvent(event.eventType)
	return HStack(h, {
		gap: "2.5",
		align: "baseline",
		as: "li",
		className: "border-l border-border-subtle py-1.5 pl-3 text-xs",
	})
		.key(event.id)
		.children(
			StatusDot(h, { tone: presentation.tone, className: "mt-1" }),
			h.span
				.attrs({ class: "min-w-0 flex-1 truncate text-foreground-soft", title: event.title })
				.children(event.title),
			event.branchName !== "" &&
				TextLinkButton(h, {
					tone: "muted",
					isMono: true,
					size: "2xs",
					className: "block min-w-0 max-w-[40%] truncate",
				})
					.attr("title", event.branchName)
					.on("click", onBranch(event.branchName))
					.children(event.branchName),
			event.actorLogin !== null &&
				h.span
					.class("hidden shrink-0 text-2xs text-muted-foreground sm:inline")
					.children(event.actorLogin),
			event.url !== null &&
				h.a
					.attrs({
						"aria-label": "Open in PlanetScale",
						class: typographyClass({
							tone: "muted",
							hoverTone: "foreground",
							className: "shrink-0",
						}),
						href: event.url,
						rel: "noreferrer",
						target: "_blank",
					})
					.children(Icon(h, "ExternalLinkIcon", { size: 12 })),
			RelativeTime(h, {
				value: event.occurredAt,
				...clock,
				className: typographyClass({ tone: "muted", numeric: true, className: "shrink-0" }),
			}),
		)
}

const ActivityLoading = <M>(h: Html.H<M>) =>
	VStack(h, { as: "ul" }).children(
		...Arr.makeBy(4, (index) =>
			h.li
				.class("border-l border-border-subtle py-1.5 pl-3")
				.children(
					Skeleton(h, { className: cn("h-3", Num.remainder(index, 2) === 0 ? "w-64" : "w-48") }),
				),
		),
	)

export const ActivitySection = <M>(
	h: Html.H<M>,
	events: AsyncResult.AsyncResult<ReadonlyArray<EventEntry>, LoadFailure>,
	clock: Clock,
	onBranch: (branch: string) => M,
) => {
	const loaded = AsyncResult.isSuccess(events) ? events.value : []
	const isWaiting = AsyncResult.isSuccess(events) && events.waiting
	const body = AsyncResult.isInitial(events)
		? ActivityLoading(h)
		: AsyncResult.isFailure(events)
			? Typography(h, { size: "xs", tone: "muted", as: "p", className: "py-2" }).children(
					"Couldn't load the deploy timeline for this window",
				)
			: loaded.length === 0
				? h.p
						.class("py-3 text-xs text-muted-foreground")
						.children("No deploys or branch events in this window")
				: h.ul
						.attrs({
							class: cn("flex flex-col", refreshingClass(isWaiting)),
							"aria-busy": isWaiting ? "true" : undefined,
						})
						.children(...Arr.map(loaded, (event) => ActivityRow(h, event, clock, onBranch)))
	return h.section.class("space-y-2").children(
		SectionHeading(h, {
			title: "Activity",
			actions: Typography(h, { size: "2xs", tone: "muted", mono: true }).children(
				String(loaded.length),
			),
		}),
		body,
	)
}

const InsightsNotice = <M>(h: Html.H<M>, children: ReadonlyArray<View.Content<M> | string>) =>
	EmptyMessage(h, { dashed: true, fill: "faint", size: "xs", className: "px-3 py-4" }).children(...children)

const QueriesLoading = <M>(h: Html.H<M>) =>
	SkeletonList(h, { rows: 3, rowClassName: "h-[52px] rounded-md", className: "gap-1.5" })

const Unavailable = <M>(h: Html.H<M>, failure: LoadFailure) =>
	ErrorState(h, { failure, title: "PlanetScale Query Insights are unavailable", variant: "inline" })

const InsightsList = <M>(h: Html.H<M>, response: QueryInsights, database: string, clock: Clock) => {
	if (response.unavailableReason !== null && response.unavailableReason !== "")
		return InsightsNotice(h, [response.unavailableReason])
	if (response.rows.length === 0)
		return InsightsNotice(h, [
			"No queries recorded on",
			" ",
			Typography(h, { tone: "soft", mono: true }).children(database, "/", response.branch),
			" ",
			"in this window.",
		])
	return h.div.class("space-y-1.5").children(
		...Arr.map(response.rows, (row) =>
			Panel(h, { className: "px-2.5 py-2" })
				.key(row.fingerprint)
				.children(
					HStack(h, { gap: "2", align: "start", justify: "between" }).children(
						h.p
							.attrs({
								class: "min-w-0 flex-1 truncate font-mono text-2xs font-medium text-foreground",
								title: row.normalizedSql,
							})
							.children(row.normalizedSql),
						h.span
							.class(
								cn(
									"shrink-0 text-3xs tabular-nums",
									errorRateLevel(row.errorRate) === "neutral"
										? "text-muted-foreground"
										: errorRateClass(row.errorRate),
								),
							)
							.children(formatErrorRate(row.errorRate)),
					),
					HStack(h, {
						align: "center",
						wrap: true,
						className: "mt-1.5 gap-x-3 gap-y-1 text-3xs text-muted-foreground",
					}).children(
						Typography(h, { numeric: true }).children(formatNumber(row.queryCount), " calls"),
						Typography(h, { numeric: true }).children(
							"p50 ",
							LatencyValue(h, {
								ms: row.p50LatencyMillis,
								scale: "p50",
								className: "text-3xs",
							}),
						),
						Typography(h, { numeric: true }).children(
							"p99 ",
							LatencyValue(h, {
								ms: row.p99LatencyMillis,
								scale: "p99",
								className: "text-3xs",
							}),
						),
						Typography(h, { numeric: true }).children(
							formatNumber(row.rowsReadPerQuery),
							" rows read/query",
						),
						row.statementType !== null &&
							row.statementType !== "" &&
							h.span.class("uppercase").children(row.statementType),
						row.lastRunAt !== null &&
							RelativeTime(h, {
								value: row.lastRunAt,
								...clock,
								prefix: "last run",
								mono: true,
								className: "ml-auto text-foreground-subtle",
							}),
					),
				),
		),
	)
}

/** A failed refetch shows the failure (no stale rows), as the Foldkit page did. */
export const TopQueries = <M>(
	h: Html.H<M>,
	insights: AsyncResult.AsyncResult<QueryInsights, LoadFailure>,
	database: string,
	clock: Clock,
) =>
	AsyncResult.matchWithError(insights, {
		onInitial: () => QueriesLoading(h),
		onError: (failure) => Unavailable(h, failure),
		onDefect: (defect) => Unavailable(h, toLoadFailure(defect)),
		onSuccess: ({ value }) => InsightsList(h, value, database, clock),
	})
