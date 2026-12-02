// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { EMPTY_VALUE, formatPercent } from "@maple/ui/lib/format"
import type { ServiceWorkload } from "@maple/web-data/warehouse/service-infra"
import { AppRoute, hrefOf } from "../../../route"
import {
	type RuntimeLink,
	runtimeLink,
	type ServiceRuntime,
	workloadLink,
} from "../../../page/kit/service-runtimes"
import type { TimeSearch } from "../../../page/kit/time-controls"
import { PageDocsLink } from "../../kit/SignalEmptyState"
import { CodeBlock } from "../../kit/CodeBlock"
import { hstackClass } from "@maple/views/ui/stack"
import { Array as Arr, String as Str } from "effect"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel } from "@maple/views/kit/Panel"
import { ScrollArea } from "@maple/views/kit/ScrollArea"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The service panel's Infrastructure tab (Effect UI), as `page/service-map/view-service-infra`: the platform resources the service runs as, its
// Kubernetes workloads, and how to link either when neither matched.

type KnownKind = "deployment" | "statefulset" | "daemonset"
const knownKindOf = (kind: string): KnownKind | null =>
	kind === "deployment" || kind === "statefulset" || kind === "daemonset" ? kind : null

const podsHref = (workload: ServiceWorkload, kind: KnownKind | null, time: TimeSearch): string => {
	const namespaces = workload.namespace ? [workload.namespace] : undefined
	const byKind =
		kind === "deployment"
			? { deployments: [workload.workloadName] }
			: kind === "statefulset"
				? { statefulsets: [workload.workloadName] }
				: kind === "daemonset"
					? { daemonsets: [workload.workloadName] }
					: {}
	const href = hrefOf(AppRoute.InfraKubernetesPods({ search: { ...time, ...byKind, namespaces } }))
	// Orders the search keys: the kind filter, then namespaces.
	const [path, query] = Str.split("?")(href)
	if (query === undefined) return href
	const pairs = Str.split("&")(query)
	const isNamespaces = (pair: string) => Str.startsWith("namespaces=")(pair)
	return `${path}?${Arr.join([...Arr.filter(pairs, (pair) => !isNamespaces(pair)), ...Arr.filter(pairs, isNamespaces)], "&")}`
}

const utilization = (value: number | null): string => (value == null ? EMPTY_VALUE : formatPercent(value))

const workloadRow = <M>(h: Html.H<M>, workload: ServiceWorkload, time: TimeSearch) => {
	const kind = knownKindOf(workload.workloadKind)
	return Panel(h, { padded: "sm", className: "space-y-2.5" }).children(
		HStack(h, { gap: "2", align: "start", justify: "between" }).children(
			h.div
				.class("min-w-0 flex-1")
				.children(
					Eyebrow(h, { as: "div", className: hstackClass({ gap: "1.5" }) }, [
						Icon(h, "CubeIcon", { size: 12 }),
						h.span(workload.workloadKind),
					]),
					h.p
						.class("text-xs font-medium text-foreground truncate mt-0.5")
						.children(workload.workloadName),
					h.p
						.class("text-3xs text-muted-foreground mt-0.5 truncate")
						.children(
							workload.namespace || "default",
							workload.clusterName ? ` · ${workload.clusterName}` : "",
						),
				),
			VStack(h, { align: "end", className: "gap-px shrink-0" }).children(
				Eyebrow(h, {}, ["Pods"]),
				Typography(h, { size: "sm", tone: "foreground", weight: "semibold", numeric: true }).children(
					String(workload.podCount),
				),
			),
		),
		KeyValueList(h, { className: "grid grid-cols-2 gap-2 text-3xs" }).children(
			KeyValue(h, { label: "CPU", mono: true, className: "rounded-sm bg-surface-sunken px-2 py-1" }, [
				utilization(workload.avgCpuLimitUtilization),
			]),
			KeyValue(
				h,
				{ label: "Memory", mono: true, className: "rounded-sm bg-surface-sunken px-2 py-1" },
				[utilization(workload.avgMemoryLimitUtilization)],
			),
		),
		HStack(h, { gap: "3", align: "center", className: "pt-0.5" }).children(
			kind === null
				? []
				: [
						TextLink(h, {
							href: workloadLink(workload, time).href,
							className: "text-3xs",
						}).children("View workload →"),
					],
			TextLink(h, { href: podsHref(workload, kind, time), size: "3xs" }).children("View pods →"),
		),
	)
}

/** A platform resource the service runs as, linked to its infra page. */
const runtimeRow = <M>(h: Html.H<M>, link: RuntimeLink) =>
	h.a
		.class(
			"group block rounded-md focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
		)
		.attr("href", link.href)
		.key(link.key)
		.children(
			Panel(h, { padded: "sm", isGroupHovered: true, className: "space-y-1" }).children(
				Eyebrow(h, { as: "div", className: hstackClass({ gap: "1.5" }) }, [
					Icon(h, link.icon, { size: 12 }),
					h.span(link.label),
				]),
				HStack(h, { gap: "2", justify: "between" }).children(
					Typography(h, {
						size: "xs",
						tone: "foreground",
						weight: "medium",
						mono: true,
						truncate: true,
						as: "p",
						className: "min-w-0",
					}).children(link.name),
					Icon(h, "ArrowRightIcon", {
						size: 12,
						className: "shrink-0 text-muted-foreground group-hover:text-primary",
					}),
				),
				link.location.length === 0
					? []
					: [
							Typography(h, { size: "3xs", tone: "muted", truncate: true, as: "p" }).children(
								Arr.join(link.location, " · "),
							),
						],
			),
		)

/** No platform resource and no Kubernetes workload matched: how each one gets linked. */
const infraEmptyState = <M>(h: Html.H<M>) =>
	h.div
		.class("rounded-md border border-dashed bg-surface-faint p-4 space-y-3")
		.children(
			HStack(h, { gap: "2" }).children(
				Icon(h, "CubeIcon", { size: 14, className: "text-foreground-faint" }),
				Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "p" }).children(
					"Not linked to any infrastructure",
				),
			),
			Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				"Set ",
				InlineCode(h).children("OTEL_SERVICE_NAME"),
				" to the name of its Cloud Run service, Lambda function, ECS service, Railway service or Cloudflare Worker, and connect that platform under Infrastructure. A Vercel project links once its team is connected.",
			),
			Typography(h, { size: "2xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
				"On Kubernetes, install the maple-k8s-infra Helm chart and label the namespace so spans carry ",
				InlineCode(h).children("k8s.deployment.name"),
				":",
			),
			CodeBlock(h, { code: "kubectl label namespace <ns> maple.io/instrument=true", lang: "shell" }),
			PageDocsLink(h, "kubernetes"),
		)

const section = <M>(h: Html.H<M>, title: string, rows: ReadonlyArray<View.Content<M>>) =>
	h.div
		.class("space-y-2")
		.children(Eyebrow(h, { as: "h4" }, [title]), h.div.class("space-y-2").children(rows))

export const InfrastructureTab = <M>(
	h: Html.H<M>,
	workloads: ReadonlyArray<ServiceWorkload>,
	runtimes: ReadonlyArray<ServiceRuntime>,
	time: TimeSearch,
) => [
	ScrollArea(h, { idPrefix: "service-map-infra-scroll", className: "h-full" }).children(
		h.div.class("p-4 space-y-4").children(
			workloads.length === 0 && runtimes.length === 0
				? [infraEmptyState(h)]
				: [
						...(runtimes.length === 0
							? []
							: [
									section(
										h,
										"Runs on",
										Arr.map(runtimes, (runtime) =>
											runtimeRow(h, runtimeLink(runtime, time)),
										),
									),
								]),
						...(workloads.length === 0
							? []
							: [
									section(
										h,
										"Kubernetes workloads",
										Arr.map(workloads, (workload) => workloadRow(h, workload, time)),
									),
								]),
					],
		),
	),
]
