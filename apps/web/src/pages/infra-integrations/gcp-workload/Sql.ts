// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A Cloud SQL instance's top queries and the app-wait callout (Effect UI), as the Foldkit `gcp/workload/view-sql`. */
import {
	gcpPoolFull,
	type GcpAppWait,
	type GcpConnectionPeak,
	type GcpStatement,
	type GcpTracedStatement,
} from "../model/gcp/cloud-sql-signals"
import { EMPTY_VALUE, formatLatency, formatNumber, formatPercent } from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { stripClass } from "@maple/views/kit/rule.helpers"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppRoute, hrefOf } from "../../../route"
import { textLinkClass } from "@maple/views/kit/text-link.helpers"
import { ColumnHead, DataTable, NUMERIC_CELL } from "../../../kit/DataTable"
import { WorkloadMessage as Message } from "./def"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { columnClass } from "@maple/views/kit/column.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { Html } from "effect/ui/html"
import type { TimeSearch } from "./Charts"
import { SectionHeading } from "../../../kit/SectionHeading"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { Pressable } from "@maple/views/kit/Pressable"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

type H = Html.H<Message>

const SHOWN = 5
const STATEMENT = columnClass({ min: "64" })
const SUB = typographyClass({ size: "3xs", tone: "muted", mono: true, truncate: true })
const MANY_ROWS = 10_000
const LOCK_WARN = 0.2
const LOCK_CRIT = 0.5
const APP_GAP = 5
const CHEVRON = { as: "span", align: "stretch", justify: "center", className: "w-4 shrink-0" } as const

/** The app side's p95, red once it is `APP_GAP` times the database's. */
export const appP95Tone = (db: number | null, app: number | undefined): string =>
	app === undefined
		? "text-muted-foreground"
		: db !== null && app >= Num.multiply(APP_GAP, db)
			? TONE_TEXT.crit
			: latencyToneClass(app)

/** A statement's share of time waiting on locks. */
export const lockTone = (share: number): string =>
	share >= LOCK_CRIT ? TONE_TEXT.crit : share >= LOCK_WARN ? TONE_TEXT.warn : "text-muted-foreground"

const head = <M>(h: Html.H<M>, label: string, width: string, align?: "right", hidden?: string) =>
	ColumnHead(h, { label, width, align, hidden })

const callers = <M>(h: Html.H<M>, traced: GcpTracedStatement | undefined) => {
	if (traced === undefined) return h.div.class(cn(SUB, TONE_TEXT.warn)).children("not traced")
	const more = Num.subtract(traced.serviceCount, traced.services.length)
	return h.div
		.class(SUB)
		.children("called by ", Arr.join(traced.services, " · "), more > 0 ? ` +${more}` : null)
}

const statementRow = <M>(
	h: Html.H<M>,
	row: GcpStatement,
	traced: GcpTracedStatement | undefined,
	isPeeked: boolean,
	onStatement: (queryHash: string) => M,
) => {
	const rowsPerCall = row.calls > 0 ? Num.divideUnsafe(row.rows, row.calls) : undefined
	const db = row.p95LatencyMillis
	const app = traced?.appP95Ms
	return Pressable(h, {
		label: `Open statement: ${row.querystring}`,
		selectedLane: isPeeked,
		className: stripClass(
			"row",
			"flex w-full items-center gap-4 text-left hover:bg-surface-sunken active:bg-surface-sunken focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none",
		),
	})
		.attr("aria-current", isPeeked ? "true" : undefined)
		.on("click", onStatement(row.queryHash))
		.children(
			h.div
				.class(cn(STATEMENT, "space-y-0.5"))
				.children(
					Typography(h, { size: "xs", tone: "foreground", mono: true, truncate: true, as: "div" })
						.attr("title", row.querystring)
						.children(row.querystring),
					callers(h, traced),
				),
			h.div.class(cn("w-16 text-foreground-soft", NUMERIC_CELL)).children(formatNumber(row.calls)),
			h.div
				.class(cn("w-20", NUMERIC_CELL, db === null ? "text-muted-foreground" : latencyToneClass(db)))
				.children(db === null ? EMPTY_VALUE : formatLatency(db)),
			h.div
				.class(cn("w-20", NUMERIC_CELL, appP95Tone(db, app)))
				.children(app === undefined ? EMPTY_VALUE : formatLatency(app)),
			h.div
				.class(
					cn(
						"hidden w-16 md:block",
						NUMERIC_CELL,
						(rowsPerCall ?? 0) >= MANY_ROWS ? TONE_TEXT.warn : "text-foreground-soft",
					),
				)
				.children(rowsPerCall === undefined ? EMPTY_VALUE : formatNumber(Num.round(rowsPerCall, 0))),
			h.div
				.class(cn("w-[56px]", NUMERIC_CELL, lockTone(row.lockShare)))
				.children(formatPercent(row.lockShare)),
			h.div
				.class("hidden w-28 items-center gap-2 md:flex")
				.children(
					Meter(h, { value: row.executionShare, tone: "neutral", className: "w-14" }),
					Typography(h, { size: "2xs", tone: "soft", numeric: true }).children(
						formatPercent(row.executionShare),
					),
				),
			HStack(h, CHEVRON)
				.class(isPeeked ? "text-foreground" : "text-muted-foreground")
				.attr("aria-hidden", "true")
				.children(Icon(h, "ChevronRightIcon", { size: 14 })),
		)
}

const notice = <M>(h: Html.H<M>, text: string) =>
	EmptyMessage(h, { dashed: true, fill: "faint", size: "xs", className: "px-3 py-4" }).children(text)

export type TopQueriesInputs<M> = Readonly<{
	onStatement: (queryHash: string) => M
	onShowAll: M
	/** The statements read: answered (refreshing or not), failed, or neither while it loads. */
	read: Readonly<{ isLoaded: boolean; isWaiting: boolean; failure: LoadFailure | null }>
	rows: ReadonlyArray<GcpStatement>
	unavailableReason: string | null
	traced: ReadonlyMap<string, GcpTracedStatement>
	showAll: boolean
	/** The statement open in the side panel. */
	peekHash: string | undefined
}>

export const TopQueries = <M>(h: Html.H<M>, inputs: TopQueriesInputs<M>) => {
	const body = (isWaiting: boolean) => {
		const { rows } = inputs
		if (inputs.unavailableReason !== null) return notice(h, inputs.unavailableReason)
		if (rows.length === 0) return notice(h, "Query Insights recorded no statements in this window.")
		const shown = inputs.showAll ? rows : rows.slice(0, SHOWN)
		return DataTable(
			h,
			{ ariaLabel: "Top queries", isWaiting },
			[
				head(h, "Statement", STATEMENT),
				head(h, "Calls", "w-16", "right"),
				head(h, "DB p95", "w-20", "right"),
				head(h, "App p95", "w-20", "right"),
				head(h, "Rows", "w-16", "right", "hidden md:flex"),
				head(h, "Lock", "w-[56px]", "right"),
				head(h, "Total time", "w-28", undefined, "hidden md:flex"),
				HStack(h, CHEVRON),
			],
			[
				...Arr.map(shown, (row) =>
					statementRow(
						h,
						row,
						inputs.traced.get(row.queryHash),
						row.queryHash === inputs.peekHash,
						inputs.onStatement,
					),
				),
				HStack(h, {
					gap: "4",
					align: "center",
					justify: "between",
					className: "px-4 py-2.5 font-mono text-2xs text-muted-foreground",
				}).children(
					h.span(
						rows.length > shown.length
							? `${Num.subtract(rows.length, shown.length)} more · `
							: "",
						"rows = rows per call · lock = share of DB time waiting on locks",
					),
					rows.length > SHOWN
						? TextLinkButton(h, { className: "shrink-0" })
								.on("click", inputs.onShowAll)
								.children(inputs.showAll ? "Show fewer" : `Show all ${rows.length}`)
						: null,
				),
			],
		)
	}
	const failed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: "Query Insights is unavailable", variant: "inline" })
	return h.section
		.class("space-y-3")
		.children(
			SectionHeading(h, { title: "Top queries", hint: "by total time, Query Insights and traces" }),
			inputs.read.isLoaded
				? body(inputs.read.isWaiting)
				: inputs.read.failure !== null
					? failed(inputs.read.failure)
					: SkeletonList(h, { rows: 3, rowClassName: "h-[48px] rounded-md", className: "gap-1.5" }),
		)
}

export const Figure = <M>(h: Html.H<M>, value: string, caption: string, className?: string) =>
	VStack(h, { align: "start", className: "@2xl:items-end" }).children(
		h.span
			.class(
				cn(
					typographyClass({
						size: "sm",
						tone: "foreground",
						weight: "semibold",
						numeric: true,
					}),
					className,
				),
			)
			.children(value),
		Typography(h, { size: "3xs", tone: "muted", mono: true }).children(caption),
	)

/** A statement's app-side p95 far over its database-side p95. */
export const AppWaitCallout = (
	h: H,
	wait: GcpAppWait,
	peak: GcpConnectionPeak | undefined,
	instanceName: string,
	timeSearch: TimeSearch,
) => {
	const idle = Num.round(peak?.idleInTransaction ?? 0, 0)
	const why =
		peak !== undefined && peak.max !== null && gcpPoolFull(peak)
			? `The gap is waiting for a connection: ${instanceName} sat at ${Num.round(peak.open, 0)} of ${peak.max}${idle > 0 ? `, and ${idle} of them were idle in transaction` : ""}. Fix the pool, not the query.`
			: "The time is spent outside the database: the network, or waiting on the connection pool."
	return h.div.class("@container rounded-md border border-severity-error-a4").children(
		h.div.class("flex flex-col @2xl:flex-row @2xl:items-center").children(
			h.div
				.class("min-w-0 flex-1 space-y-1 px-4 py-3")
				.children(
					Typography(h, { size: "sm", tone: "foreground", weight: "medium", as: "p" }).children(
						wait.service,
						" waits ",
						formatLatency(wait.appP95Ms),
						" for a query the database runs in",
						" ",
						formatLatency(wait.dbP95Ms),
					),
					Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true, as: "p" })
						.attr("title", wait.statement)
						.children(wait.statement),
					h.p
						.class("max-w-prose text-xs text-muted-foreground")
						.children("Same statement, p95 from both ends. ", why),
				),
			HStack(h, {
				gap: "6",
				align: "center",
				className: "border-t px-4 py-3 @2xl:self-stretch @2xl:border-t-0 @2xl:border-l @2xl:px-5",
			}).children(
				Figure(h, formatLatency(wait.appP95Ms), "app p95", "text-severity-error"),
				Figure(h, formatLatency(wait.dbP95Ms), "database"),
				h.a
					.class(textLinkClass("primary", true, "ml-auto text-xs @2xl:ml-0"))
					.attr(
						"href",
						hrefOf(
							AppRoute.Traces({
								search: {
									...timeSearch,
									services: [wait.service],
									minDurationMs: Num.round(wait.appP95Ms, 0),
								},
							}),
						),
					)
					.children("Slow traces"),
			),
		),
	)
}
