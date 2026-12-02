// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The workload's right rail (Effect UI), as the Foldkit `gcp/workload/view-rail`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import type { GcpResource } from "@maple/domain/http"
import { DetailRailField, DetailRailGroup, DetailRailMetaRow } from "@maple/views/kit/DetailRail"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import type { GcpConsoleLinks } from "../../../../page/infra-integrations/gcp/inventory"
import { gcpStateLabel } from "../../../../page/infra-integrations/gcp/tabs"
import type { GcpRailFact } from "../../../../page/infra-integrations/gcp/workload-signals"
import { AppRoute, hrefOf } from "../../../../route"
import type { TimeSearch } from "./Charts"

const RAIL_TITLE = {
	cloudRun: "Cloud Run service",
	cloudFunctions: "Cloud Function",
	gke: "GKE container",
	computeEngine: "VM instance",
	cloudSql: "Cloud SQL instance",
	pubsub: "Pub/Sub subscription",
	loadBalancing: "Load balancer",
} as const satisfies Record<GcpInfraServiceId, string>

const FACT_TONE = {
	ok: "text-severity-info",
	warn: "text-severity-warn",
	crit: "text-severity-error",
} as const

const RAIL_LINK =
	"group -mx-2 flex h-8 items-center gap-2 rounded-md px-2 text-xs text-foreground-soft hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground"

const Label = <M>(h: Html.H<M>, text: string) =>
	Typography(h, { truncate: true, className: "min-w-0 flex-1" }).children(text)

const Chevron = <M>(h: Html.H<M>) =>
	Icon(h, "ChevronRightIcon", {
		size: 12,
		className: "shrink-0 text-foreground-faint group-hover:text-foreground",
	})

const LinkBody = <M>(h: Html.H<M>, name: IconName, text: string): ReadonlyArray<View.Content<M>> => [
	Icon(h, name, { size: 14, className: "shrink-0 text-muted-foreground group-hover:text-foreground" }),
	Label(h, text),
	Chevron(h),
]

const RailLink = <M>(h: Html.H<M>, href: string) => h.a.attrs({ class: RAIL_LINK, href })

const ExternalLink = <M>(h: Html.H<M>, href: string, name: IconName, text: string) =>
	h.a.attrs({ class: RAIL_LINK, href, rel: "noreferrer", target: "_blank" }).children(
		Icon(h, name, { size: 14, className: "shrink-0 text-muted-foreground group-hover:text-foreground" }),
		Label(h, text),
		Icon(h, "ExternalLinkIcon", {
			size: 12,
			className: "shrink-0 text-foreground-faint group-hover:text-foreground",
		}),
	)

/** Rail keys in sentence case; the signal modules keep lowercase keys for their own prose. */
const railKey = (label: string): string => {
	const [first, ...rest] = Str.split(" ")(label)
	const lead = first === "cpu" ? "CPU" : Str.toUpperCase(Str.slice(0, 1)(first)) + Str.slice(1)(first)
	return Arr.join([lead, ...rest], " ")
}

const FactRow = <M>(h: Html.H<M>, fact: GcpRailFact) =>
	DetailRailMetaRow(h, {
		label: railKey(fact.label),
		value: fact.value,
		valueClassName: fact.tone === undefined ? undefined : FACT_TONE[fact.tone],
	})

export type RailOptions = Readonly<{
	service: GcpInfraServiceId
	project: string | undefined
	location: string | undefined
	resource: GcpResource | undefined
	facts: ReadonlyArray<GcpRailFact>
	health: ReadonlyArray<GcpRailFact>
	traced: Readonly<{ name: string; service: string | null }> | undefined
	logs: Readonly<{ service: string; attrs: ReadonlyArray<string> }>
	serviceMap: Readonly<{ focusService: string | undefined }> | undefined
	consoleLinks: GcpConsoleLinks
	timeSearch: TimeSearch
}>

export const WorkloadRail = <M>(h: Html.H<M>, options: RailOptions) => {
	const inventory = options.service === "gke" ? undefined : options.resource
	const labels =
		inventory === undefined
			? []
			: Arr.map(Rec.toEntries(inventory.labels), ([key, value]) => `${key}=${value}`)
	const tracedService = options.traced?.service ?? null
	const { timeSearch } = options
	return VStack(h).children(
		DetailRailGroup(h, RAIL_TITLE[options.service]).children(
			DetailRailMetaRow(h, { label: "Location", value: options.location }),
			DetailRailMetaRow(h, { label: "Project", value: options.project }),
			DetailRailMetaRow(h, {
				label: "State",
				value:
					inventory === undefined || inventory.state === null
						? null
						: gcpStateLabel(inventory.state),
			}),
			...Arr.map(options.facts, (fact) => FactRow(h, fact)),
			labels.length === 0
				? null
				: DetailRailField(h, { label: "Labels" }).children(
						HStack(h, { gap: "1", align: "stretch", wrap: true }).children(
							...Arr.map(labels, (text) =>
								HStack(h, {
									align: "stretch",
									shrink: true,
									as: "span",
									className: "max-w-full",
								})
									.attr("title", text)
									.children(
										InlineCode(h, { className: "truncate text-2xs/[18px]" }).children(
											text,
										),
									),
							),
						),
					),
		),
		options.health.length === 0
			? null
			: DetailRailGroup(h, "Health").children(...Arr.map(options.health, (fact) => FactRow(h, fact))),
		options.traced === undefined
			? null
			: DetailRailGroup(h, "Traced as").children(
					options.traced.service === null
						? Typography(h, {
								size: "2xs",
								tone: "muted",
								as: "p",
								className: "leading-relaxed",
							}).children(
								`No service named ${options.traced.name} sent spans in this window, so Google Cloud's metrics are all there is.`,
							)
						: RailLink(
								h,
								hrefOf(
									AppRoute.Service({
										serviceName: options.traced.service,
										search: timeSearch,
									}),
								),
							).children(
								ServiceLabel(h, { serviceName: options.traced.service, className: "flex-1" }),
								Chevron(h),
							),
				),
		DetailRailGroup(h, "Explore").children(
			RailLink(
				h,
				hrefOf(
					AppRoute.Logs({
						search: {
							...timeSearch,
							services: [options.logs.service],
							attrs: options.logs.attrs.length > 0 ? [...options.logs.attrs] : undefined,
						},
					}),
				),
			).children(...LinkBody(h, "FileIcon", "Logs")),
			tracedService === null
				? null
				: RailLink(
						h,
						hrefOf(AppRoute.Traces({ search: { ...timeSearch, services: [tracedService] } })),
					).children(...LinkBody(h, "PulseIcon", "Traces")),
			options.serviceMap === undefined && tracedService === null
				? null
				: RailLink(
						h,
						hrefOf(
							AppRoute.ServiceMap({
								search: {
									...timeSearch,
									focusService:
										options.serviceMap?.focusService ?? tracedService ?? undefined,
								},
							}),
						),
					).children(...LinkBody(h, "NetworkNodesIcon", "Service map")),
		),
		DetailRailGroup(h, "Google Cloud console").children(
			ExternalLink(
				h,
				options.consoleLinks.page.href,
				"GoogleCloudMonoIcon",
				options.consoleLinks.page.label,
			),
			ExternalLink(h, options.consoleLinks.logs, "FileIcon", "Logs Explorer"),
		),
	)
}
