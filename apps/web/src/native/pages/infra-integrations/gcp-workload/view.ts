// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workload page's header, trace-gap callout and loading grid (Effect UI), as the Foldkit `gcp/workload/view`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { GCP_INFRA_SERVICES, type GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { formatWarehouseDateTime } from "@maple/query-engine/datetime"
import type { ErrorRateLevel } from "@maple/ui/lib/error-rate"
import { formatNumber } from "@maple/ui/lib/format"
import type { Tone } from "@maple/ui/lib/tone"
import { LinkButton } from "@maple/views/kit/Button"
import { ChartLoading } from "@maple/views/kit/ChartState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { GCP_INFRA_CHARTS } from "../../../../page/infra-integrations/gcp/charts"
import { gcpSqlEngine, gcpSqlSize } from "../../../../page/infra-integrations/gcp/cloud-sql-signals"
import { gcpWorkloadName } from "../../../../page/infra-integrations/gcp/tabs"
import type { GcpTraceGap } from "../../../../page/infra-integrations/gcp/workload-signals"
import { AppRoute, hrefOf } from "../../../../route"
import { CHART_HEIGHT } from "../../../kit/ChartCard"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { GcpServiceIcon } from "../gcp-kit/ServiceIcon"
import type { PageData } from "./derive"
import { Figure } from "./Sql"

// Product display names, cased as the breadcrumb, rail and list tables write them.
const SERVICE_KIND = {
	cloudRun: "Cloud Run",
	cloudFunctions: "Function 1st gen",
	gke: "GKE container",
	computeEngine: "VM instance",
	cloudSql: "Cloud SQL",
	pubsub: "Pub/Sub subscription",
	loadBalancing: "Load balancer",
} as const satisfies Record<GcpInfraServiceId, string>

const HEALTH_TONE = { crit: "crit", warn: "warn", neutral: "ok" } as const satisfies Record<
	ErrorRateLevel,
	Tone
>

const BARE_IDENTITY = ["Region", "Zone", "Location"]
const RAIL_IDENTITY = ["Project"]

/** The service tile with its health dot, the kind and name, then the identity chips. */
export const Header = <M>(h: Html.H<M>, service: GcpInfraServiceId, data: PageData) => {
	const keys = data.keys
	const engine = gcpSqlEngine(data.databaseVersion ?? null)
	const services = data.traceSide?.services
	const machine = Arr.filter(
		[
			keys[2] || undefined,
			data.instance === undefined ? undefined : gcpSqlSize(data.instance),
			data.instance?.availabilityType === "REGIONAL" ? "HA" : undefined,
		],
		(part): part is string => part !== undefined,
	)
	const meta = data.isCloudSql
		? [
				HeroChip(h, engine ?? SERVICE_KIND.cloudSql),
				...(services === undefined || services === 0
					? []
					: [HeroChip(h, `queried by ${services} ${services === 1 ? "service" : "services"}`)]),
				...(machine.length === 0 ? [] : [HeroChip(h, Arr.join(machine, " · "))]),
			]
		: Arr.flatMap(GCP_INFRA_SERVICES[service].identity.slice(1), ([label], index) => {
				const value = keys[index + 1]
				if (!value || RAIL_IDENTITY.includes(label)) return []
				return [
					HeroChip(h, BARE_IDENTITY.includes(label) ? value : `${Str.toLowerCase(label)} ${value}`),
				]
			})
	return PageHeroParts(h, {
		leading: h.span.class("relative shrink-0").children(
			GcpServiceIcon(h, { service, databaseVersion: data.databaseVersion, size: "lg" }),
			data.health === null
				? null
				: StatusDot(h, {
						tone: HEALTH_TONE[data.health],
						className: "absolute -right-0.5 -bottom-0.5 size-2.5 ring-2 ring-background",
					}),
		),
		kind: SERVICE_KIND[service],
		title: gcpWorkloadName(service, keys),
		meta,
	})
}

const GAP_COPY = {
	cloudRun: {
		counted: (count: string) => `Cloud Run returned ${count} 5xx`,
		platform: "Cloud Run",
		why: <M>(name: View.Content<M>): ReadonlyArray<View.Content<M> | string> => [
			"Cloud Run answered them before ",
			name,
			"'s code ran: its own 503 when no instance was free, or a request timeout.",
		],
	},
	cloudFunctions: {
		counted: (count: string) => `Cloud Functions counted ${count} failed executions`,
		platform: "Cloud Functions",
		why: <M>(name: View.Content<M>): ReadonlyArray<View.Content<M> | string> => [
			"They most likely failed before ",
			name,
			" exported a span: a timeout, a crash, or memory running out.",
		],
	},
} as const

/** Google counted clearly more server errors than the spans did. */
export const TraceGapCallout = <M>(
	h: Html.H<M>,
	service: "cloudRun" | "cloudFunctions",
	gap: GcpTraceGap,
	tracedService: string,
	logsService: string,
	timeZone: string,
) => {
	const copy = GAP_COPY[service]
	const time = (ms: number) =>
		new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit" }).format(ms)
	return h.div.class("@container rounded-md border border-severity-error-a4").children(
		h.div.class("flex flex-col @2xl:flex-row @2xl:items-center").children(
			h.div.class("flex-1 space-y-1 px-4 py-3").children(
				h.p
					.class("font-prose text-sm font-medium text-foreground")
					.children(
						copy.counted(formatNumber(gap.platformErrors)),
						"; ",
						gap.tracedErrors === 0 ? "none" : formatNumber(gap.tracedErrors),
						" reached your traces",
					),
				h.p.class("max-w-prose font-prose text-xs text-muted-foreground").children(
					"The other ",
					formatNumber(gap.platformErrors - gap.tracedErrors),
					" came back",
					" ",
					time(gap.fromMs),
					"–",
					time(gap.untilMs),
					gap.peakInstances === undefined
						? ""
						: ` while instances were at their peak of ${gap.peakInstances}`,
					". ",
					// An identifier wraps whole, never at its hyphens.
					...copy.why(
						Typography(h, { mono: true, className: "whitespace-nowrap" }).children(tracedService),
					),
				),
			),
			HStack(h, {
				gap: "6",
				align: "center",
				className: "border-t px-4 py-3 @2xl:self-stretch @2xl:border-t-0 @2xl:border-l @2xl:px-5",
			}).children(
				Figure(h, formatNumber(gap.platformErrors), copy.platform, "text-severity-error"),
				Figure(h, formatNumber(gap.tracedErrors), "traces"),
				LinkButton(
					h,
					{
						variant: "outline",
						size: "sm",
						className: "ml-auto @2xl:ml-0",
						href: hrefOf(
							AppRoute.Logs({
								search: {
									services: [logsService],
									startTime: formatWarehouseDateTime(gap.fromMs),
									endTime: formatWarehouseDateTime(gap.untilMs),
								},
							}),
						),
					},
					["Logs at those times", Icon(h, "ArrowRightIcon")],
				),
			),
		),
	)
}

export const LoadingGrid = <M>(h: Html.H<M>, service: GcpInfraServiceId) =>
	Grid(h, { cols: 1, lg: 2, gap: "4" }).children(
		...Arr.map(GCP_INFRA_CHARTS[service], () =>
			ChartLoading(h, { variant: "line", height: CHART_HEIGHT }),
		),
	)
