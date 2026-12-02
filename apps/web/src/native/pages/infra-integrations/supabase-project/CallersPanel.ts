// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Services calling this project": the org's client spans to the project's API and pooler. */
import type { Html } from "@effect/ui/html"
import type { SupabaseProjectCaller, SupabaseProjectCallersResponse } from "@maple/domain/http"
import { formatErrorRate, formatLatency, formatRate } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { ERROR_RATE_LIMIT } from "../../../../page/infra-integrations/supabase/health"
import { callerMixText } from "../../../../page/infra-integrations/supabase/project/derive"
import { docsUrl } from "../../../../page/kit/docs"
import { AppRoute, hrefOf } from "../../../../route"
import type { InfraSupabaseProjectSearch } from "../../../../route/search"
import { ColumnHead, DataTable, NUMERIC_CELL } from "../../../kit/DataTable"
import { type SparkWindow, WindowSparkline } from "../../../kit/WindowSparkline"
import { PanelEmpty, PanelLink, ResultBody } from "../supabase-kit/parts"

type Search = typeof InfraSupabaseProjectSearch.Type

const SERVICE_MAP_HREF = hrefOf(AppRoute.ServiceMap({ search: {} }))

const Trend = <M>(h: Html.H<M>, caller: SupabaseProjectCaller, window: SparkWindow | null) =>
	window === null
		? h.div.class("h-5 w-24")
		: h.div.class("h-5 w-24 text-chart-p50").children(
				WindowSparkline(h, {
					points: Arr.map(caller.series, (bucket) => ({
						bucket: bucket.bucket,
						value: bucket.calls,
					})),
					window,
					color: "currentColor",
					className: "h-5",
					label: `${caller.serviceName} calls over the time range`,
				}),
			)

const CallerRow = <M>(
	h: Html.H<M>,
	search: Search,
	caller: SupabaseProjectCaller,
	spark: SparkWindow | null,
) =>
	HStack(h, {
		gap: "4",
		align: "center",
		className: "border-b border-border-subtle px-4 py-2.5 last:border-0",
	})
		.key(caller.serviceName)
		.children(
			TextLink(h, {
				href: hrefOf(
					AppRoute.Service({
						serviceName: caller.serviceName,
						search: {
							startTime: search.startTime,
							endTime: search.endTime,
							timePreset: search.timePreset,
						},
					}),
				),
				tone: "inherit",
				size: "xs",
				className: "flex w-0 min-w-40 flex-1 gap-2 hover:text-primary active:text-primary",
			}).children(
				StatusDot(h, { tone: "custom", className: "bg-chart-1" }),
				Typography(h, { mono: true, truncate: true })
					.attr("title", caller.serviceName)
					.children(caller.serviceName),
			),
			h.span
				.class("hidden w-56 truncate font-mono text-2xs text-muted-foreground md:block")
				.children(callerMixText(caller.mix)),
			h.span.class(cn(NUMERIC_CELL, "w-20 text-right")).children(formatRate(caller.callsPerMinute)),
			h.span.class(cn(NUMERIC_CELL, "w-20 text-right")).children(formatLatency(caller.p95DurationMs)),
			h.span
				.class(
					cn(
						NUMERIC_CELL,
						"w-16 text-right",
						caller.errorRate >= ERROR_RATE_LIMIT && "text-severity-error",
					),
				)
				.children(formatErrorRate(caller.errorRate)),
			HStack(h, { align: "stretch", justify: "end", className: "w-24" }).children(
				Trend(h, caller, spark),
			),
		)

const HEAD = [
	{ label: "Service", width: "w-0 min-w-40 flex-1" },
	{ label: "Calls to", width: "w-56", hidden: "hidden md:flex" },
	{ label: "Calls / min", width: "w-20", align: "right" },
	{ label: "P95", width: "w-20", align: "right" },
	{ label: "Errors", width: "w-16", align: "right" },
	{ label: "Trend", width: "w-24", align: "right" },
] as const

const NoCallers = <M>(h: Html.H<M>) =>
	PanelEmpty(h, [
		"This fills in when your instrumented services call this project's URL or its pooler. ",
		TextLink(h, { href: docsUrl("instrumentation"), tone: "muted", className: "inline underline" })
			.attrs({ target: "_blank", rel: "noopener noreferrer" })
			.children("Instrument a service"),
	])

export type CallersPanelOptions<M> = Readonly<{
	callers: AsyncResult.AsyncResult<SupabaseProjectCallersResponse, LoadFailure>
	search: Search
	spark: SparkWindow | null
	onRetry: M
}>

export const CallersPanel = <M>(h: Html.H<M>, options: CallersPanelOptions<M>) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Services calling this project",
			description: "From your traces: client spans to this project's API and its pooler",
			action: PanelLink(h, SERVICE_MAP_HREF, "Open service map"),
		}),
		ResultBody(h, options.callers, {
			rows: 3,
			failureTitle: "Couldn't load the calling services",
			onRetry: options.onRetry,
			render: (response) =>
				response.callers.length === 0
					? NoCallers(h)
					: DataTable(
							h,
							{ ariaLabel: "Services calling this project", className: "border-b-0" },
							Arr.map(HEAD, (column) => ColumnHead(h, column)),
							Arr.map(response.callers, (caller) =>
								CallerRow(h, options.search, caller, options.spark),
							),
						),
		}),
	)
