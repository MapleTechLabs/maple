// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Actionable troubleshooting & collector setup guide rendered inside `StackedMetricsPanel`
 * when an infra resource has no metrics in the selected window (Effect UI).
 */
import type { Html } from "effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { CardLink } from "@maple/views/kit/CardButton"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Number as Num } from "effect"
import { docsUrl, type DocsPage } from "../../../kit/docs"
import type { TimeSearch } from "../../../kit/view-tabs"
import { AppRoute, hrefOf } from "../../../route"
import { logsHrefForResource, type ResourceAttrCondition } from "./DetailPivots"
import type { WorkloadKind } from "../../../queries/kubernetes"

export type InfraResourceTarget =
	| Readonly<{ kind: "host"; hostName: string }>
	| Readonly<{
			kind: "container"
			containerName: string
			containerId?: string | undefined
			hostName?: string | undefined
	  }>
	| Readonly<{ kind: "node"; nodeName: string; cluster?: string | undefined }>
	| Readonly<{ kind: "pod"; podName: string; namespace?: string | undefined }>
	| Readonly<{
			kind: "workload"
			workloadKind: WorkloadKind
			workloadName: string
			namespace?: string | undefined
	  }>

export type InfraNoDataGuideInputs<M> = Readonly<{
	target: InfraResourceTarget
	timeSearch: TimeSearch
	onOpenInstall: M
}>

type TextSegment = string | Readonly<{ code: string }>

type DiagnosticStep = Readonly<{
	id: string
	title: string
	body: ReadonlyArray<TextSegment>
	command?: string | undefined
	commandLabel?: string | undefined
}>

type ResourceGuideConfig = Readonly<{
	noun: string
	docs: DocsPage
	metricPrefix: string
	filterLabel: string
	filterValue: string
	logsLink: Readonly<{
		title: string
		description: string
		attrs: ReadonlyArray<ResourceAttrCondition>
	}>
	expectedMetrics: ReadonlyArray<string>
	steps: ReadonlyArray<DiagnosticStep>
}>

const guideConfigFor = (target: InfraResourceTarget): ResourceGuideConfig => {
	switch (target.kind) {
		case "host":
			return {
				noun: "host",
				docs: "hosts",
				metricPrefix: "system.",
				filterLabel: "host.name",
				filterValue: target.hostName,
				logsLink: {
					title: "Check host logs",
					description: "See if logs are arriving for this host in this window",
					attrs: [["host.name", target.hostName]],
				},
				expectedMetrics: [
					"system.cpu.utilization",
					"system.memory.utilization",
					"system.filesystem.utilization",
					"system.network.io",
					"system.cpu.load_average.15m",
				],
				steps: [
					{
						id: "host-utilization",
						title: "Enable utilization metrics in hostmetrics",
						body: [
							"Upstream ",
							{ code: "otelcol-contrib" },
							" leaves ",
							{ code: "system.cpu.utilization" },
							", ",
							{ code: "system.memory.utilization" },
							", and ",
							{ code: "system.filesystem.utilization" },
							" disabled by default. Set ",
							{ code: "enabled: true" },
							" or copy Maple's collector config via Set up collector.",
						],
					},
					{
						id: "host-resource-attr",
						title: "Verify host.name matches this page",
						body: [
							"Host charts filter by ",
							{ code: `resource.host.name = "${target.hostName}"` },
							". Ensure the ",
							{ code: "resourcedetection" },
							" processor is active in your ",
							{ code: "metrics" },
							" pipeline.",
						],
					},
					{
						id: "host-agent-logs",
						title: "Check collector status and export errors",
						body: [
							"Verify the agent is running and authenticating with ",
							{ code: "x-maple-ingest-key" },
							":",
						],
						command:
							"systemctl status maple-agent --no-pager; journalctl -u maple-agent -n 30 --no-pager",
						commandLabel: "host agent check command",
					},
				],
			}
		case "container": {
			const hasContainerId = target.containerId !== undefined && target.containerId !== ""
			const hasHostName = target.hostName !== undefined && target.hostName !== ""
			return {
				noun: "container",
				docs: "docker",
				metricPrefix: "container.",
				filterLabel: "container.name",
				filterValue: target.containerName,
				logsLink: hasContainerId
					? {
							title: "Check container logs",
							description: "See if Docker logs are arriving for this container in this window",
							attrs: [["container.id", target.containerId]],
						}
					: hasHostName
						? {
								title: "Check host logs",
								description: `Docker filelogs tag container.id; check logs on ${target.hostName}`,
								attrs: [["host.name", target.hostName]],
							}
						: {
								title: "Check app logs",
								description:
									"Check OTLP logs tagged with container.name (Docker stdout uses container.id)",
								attrs: [["container.name", target.containerName]],
							},
				expectedMetrics: [
					"container.cpu.utilization",
					"container.memory.percent",
					"container.memory.usage.total",
					"container.network.io.usage.rx_bytes",
					"container.blockio.io_service_bytes_recursive",
				],
				steps: [
					{
						id: "container-receiver",
						title: "Verify docker_stats receiver and socket access",
						body: [
							"Container charts read from the ",
							{ code: "docker_stats" },
							" receiver, which requires ",
							{ code: "/var/run/docker.sock:ro" },
							" mounted into the Maple agent.",
						],
					},
					{
						id: "container-name",
						title: "Confirm container.name matches this page",
						body: [
							"Charts filter by ",
							{ code: `resource.container.name = "${target.containerName}"` },
							". Recreated containers with a new name appear under that name instead.",
						],
					},
					{
						id: "container-agent-logs",
						title: "Inspect the Maple agent container logs",
						body: [
							"Check for Docker socket permission errors or OTLP export failures on the host:",
						],
						command: "docker logs --tail 40 maple-agent",
						commandLabel: "docker agent logs command",
					},
				],
			}
		}
		case "node":
			return {
				noun: "node",
				docs: "kubernetes",
				metricPrefix: "k8s.node.",
				filterLabel: "k8s.node.name",
				filterValue: target.nodeName,
				logsLink: {
					title: "Check node logs",
					description: "See if logs are arriving for this node in this window",
					attrs: [
						["k8s.node.name", target.nodeName],
						["k8s.cluster.name", target.cluster, { allowEmpty: true }],
					],
				},
				expectedMetrics: [
					"k8s.node.cpu.utilization",
					"k8s.node.cpu.usage",
					"k8s.node.memory.working_set",
					"k8s.node.allocatable_cpu",
					"k8s.node.uptime",
				],
				steps: [
					{
						id: "node-daemonset",
						title: "Verify the maple-k8s-infra DaemonSet is healthy",
						body: [
							"Node usage comes from the ",
							{ code: "kubeletstats" },
							" DaemonSet on each node, and allocatable capacity comes from ",
							{ code: "k8s_cluster" },
							":",
						],
						command: "kubectl -n maple get pods -o wide",
						commandLabel: "kubectl get pods command",
					},
					{
						id: "node-name",
						title: "Confirm k8s.node.name matches this page",
						body: [
							"Charts filter by ",
							{ code: `resource.k8s.node.name = "${target.nodeName}"` },
							...(target.cluster ? [" in cluster ", { code: target.cluster }] : []),
							". Autoscaled or recycled nodes stop reporting once terminated.",
						],
					},
					{
						id: "node-kubelet-logs",
						title: "Check agent logs for kubelet auth or TLS errors",
						body: ["Inspect the node collector for scrape or export failures:"],
						command: "kubectl -n maple logs -l app.kubernetes.io/component=agent --tail=40",
						commandLabel: "kubectl agent logs command",
					},
				],
			}
		case "pod":
			return {
				noun: "pod",
				docs: "kubernetes",
				metricPrefix: "k8s.pod.",
				filterLabel: "k8s.pod.name",
				filterValue: target.podName,
				logsLink: {
					title: "Check pod logs",
					description: "See if logs are arriving for this pod in this window",
					attrs: [
						["k8s.pod.name", target.podName],
						["k8s.namespace.name", target.namespace],
					],
				},
				expectedMetrics: [
					"k8s.pod.cpu_limit_utilization",
					"k8s.pod.memory_limit_utilization",
					"k8s.pod.cpu.usage",
					"k8s.pod.cpu_request_utilization",
					"k8s.pod.memory_request_utilization",
				],
				steps: [
					{
						id: "pod-collectors",
						title: "Verify kubeletstats and k8s_cluster collectors are running",
						body: [
							"Pod metrics and restart counts come from Maple's ",
							{ code: "maple-k8s-infra" },
							" Helm chart:",
						],
						command: "kubectl -n maple get pods",
						commandLabel: "kubectl get maple pods command",
					},
					{
						id: "pod-limits",
						title: "Check container resource requests and limits",
						body: [
							"Limit and request share charts only emit when containers declare ",
							{ code: "resources.limits" },
							" and ",
							{ code: "resources.requests" },
							" in the Pod spec. ",
							{ code: "k8s.pod.cpu.usage" },
							" still reports without limits.",
						],
					},
					{
						id: "pod-scope",
						title: "Confirm pod name and namespace scope",
						body: [
							"Charts filter by ",
							{ code: `resource.k8s.pod.name = "${target.podName}"` },
							...(target.namespace ? [" in namespace ", { code: target.namespace }] : []),
							". Evicted or replaced pods only show data in windows when they ran.",
						],
					},
				],
			}
		case "workload":
			return {
				noun: "workload",
				docs: "kubernetes",
				metricPrefix: "k8s.pod.",
				filterLabel: `k8s.${target.workloadKind}.name`,
				filterValue: target.workloadName,
				logsLink: {
					title: "Check workload logs",
					description: "See if logs are arriving for this workload in this window",
					attrs: [
						[`k8s.${target.workloadKind}.name`, target.workloadName],
						["k8s.namespace.name", target.namespace],
					],
				},
				expectedMetrics: [
					"k8s.pod.cpu_limit_utilization",
					"k8s.pod.memory_limit_utilization",
					"k8s.pod.cpu.usage",
				],
				steps: [
					{
						id: "workload-collectors",
						title: "Verify maple-k8s-infra collectors are running",
						body: [
							"Workload charts aggregate pod metrics from ",
							{ code: "kubeletstats" },
							" tagged by ",
							{ code: "k8sattributes" },
							":",
						],
						command: "kubectl -n maple get pods",
						commandLabel: "kubectl get maple pods command",
					},
					{
						id: "workload-limits",
						title: "Check resources.limits in the Pod template",
						body: [
							"Limit utilization charts only populate when containers define ",
							{ code: "resources.limits" },
							" on the workload.",
						],
					},
					{
						id: "workload-owner-tag",
						title: "Confirm k8sattributes tags this workload",
						body: [
							"Charts match pods carrying ",
							{ code: `k8s.${target.workloadKind}.name = "${target.workloadName}"` },
							...(target.namespace ? [" in namespace ", { code: target.namespace }] : []),
							".",
						],
					},
				],
			}
	}
}

const renderSegments = <M>(h: Html.H<M>, segments: ReadonlyArray<TextSegment>) =>
	Arr.map(segments, (seg) =>
		typeof seg === "string" ? seg : InlineCode(h, { size: "2xs" }).children(seg.code),
	)

const StepRow = <M>(h: Html.H<M>, step: DiagnosticStep, index: number) =>
	HStack(h, { gap: "3", align: "start" })
		.key(step.id)
		.children(
			HStack(h, {
				align: "center",
				justify: "center",
				className: "mt-0.5 h-5 w-5 shrink-0 rounded-full border border-border bg-surface-sunken",
			}).children(
				Typography(h, { size: "3xs", tone: "muted", weight: "medium", numeric: true }).children(
					String(Num.increment(index)),
				),
			),
			VStack(h, { gap: "1.5", grow: true, className: "min-w-0" }).children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium", as: "div" }).children(
					step.title,
				),
				Typography(h, { size: "xs", tone: "muted", as: "p", className: "leading-relaxed" }).children(
					...renderSegments(h, step.body),
				),
				step.command !== undefined &&
					HStack(h, {
						gap: "2",
						align: "center",
						justify: "between",
						className:
							"mt-1 rounded-md border border-border-subtle bg-surface-sunken px-3 py-1.5",
					}).children(
						InlineCode(h, {
							variant: "plain",
							size: "2xs",
							tone: "foreground",
							className: "min-w-0 flex-1 overflow-x-auto",
						}).children(step.command),
						CopyButton(h, {
							key: `copy-${step.id}`,
							props: {
								value: step.command,
								label: step.commandLabel ?? "diagnostic command",
								size: "icon-xs",
								variant: "ghost",
								hasTooltip: true,
							},
						}),
					),
			),
		)

type VerifyLink = Readonly<{
	id: string
	icon: IconName
	title: string
	description: string
	href: string
}>

const VerifyLinkCard = <M>(h: Html.H<M>, item: VerifyLink) =>
	CardLink(h, {
		href: item.href,
		className: "flex items-start gap-2.5 px-3 py-2.5",
	})
		.key(item.id)
		.children(
			Icon(h, item.icon, {
				size: 14,
				className: "mt-0.5 shrink-0 text-muted-foreground group-hover:text-foreground",
			}),
			VStack(h, { gap: "0.5", grow: true, className: "min-w-0" }).children(
				Typography(h, { size: "xs", tone: "foreground", weight: "medium", truncate: true }).children(
					item.title,
				),
				Typography(h, { size: "2xs", tone: "muted", className: "leading-snug" }).children(
					item.description,
				),
			),
			Icon(h, "ChevronRightIcon", {
				size: 12,
				className: "mt-1 shrink-0 text-foreground-faint group-hover:text-foreground",
			}),
		)

/** Actionable debug & collector setup panel when every metric strip on an infra detail page is empty. */
export const InfraNoDataGuide = <M>(h: Html.H<M>, inputs: InfraNoDataGuideInputs<M>) => {
	const config = guideConfigFor(inputs.target)
	const verifyLinks: ReadonlyArray<VerifyLink> = [
		{
			id: "metrics-explorer",
			icon: "ChartLineIcon",
			title: "Inspect raw metrics",
			description: `Search incoming ${config.metricPrefix}* series in Metrics Explorer`,
			href: hrefOf(AppRoute.Metrics({ search: { ...inputs.timeSearch, q: config.metricPrefix } })),
		},
		{
			id: "resource-logs",
			icon: "FileIcon",
			title: config.logsLink.title,
			description: config.logsLink.description,
			href: logsHrefForResource(config.logsLink.attrs, inputs.timeSearch),
		},
		{
			id: "setup-health",
			icon: "CircleCheckIcon",
			title: "Setup health",
			description: "Check collector and ingestion diagnostics across your org",
			href: hrefOf(AppRoute.Settings({ search: { tab: "setup-health" } })),
		},
		{
			id: "ingestion-settings",
			icon: "KeyIcon",
			title: "Ingest keys & endpoint",
			description: "Verify your OTLP endpoint and x-maple-ingest-key",
			href: hrefOf(AppRoute.Settings({ search: { tab: "ingestion" } })),
		},
	]

	return VStack(h, { gap: "0", className: "divide-y divide-border-subtle py-1" }).children(
		// Header: explain what's missing and offer immediate collector setup + docs.
		HStack(h, {
			gap: "4",
			align: "start",
			justify: "between",
			wrap: true,
			className: "py-4",
		}).children(
			HStack(h, { gap: "3", align: "start", className: "min-w-0 flex-1" }).children(
				HStack(h, {
					align: "center",
					justify: "center",
					className:
						"mt-0.5 h-8 w-8 shrink-0 rounded-md border border-border bg-surface-sunken text-muted-foreground",
				}).children(Icon(h, "SquareActivityChartIcon", { size: 15 })),
				VStack(h, { gap: "1", className: "min-w-0" }).children(
					Typography(h, { size: "sm", tone: "foreground", weight: "medium", as: "div" }).children(
						`Troubleshoot missing ${config.noun} metrics`,
					),
					Typography(h, {
						size: "xs",
						tone: "muted",
						as: "p",
						className: "leading-relaxed",
					}).children(
						"No points matched ",
						InlineCode(h, { size: "2xs" }).children(
							`${config.filterLabel} = "${config.filterValue}"`,
						),
						" in this window. Verify your collector setup or check incoming signals below.",
					),
				),
			),
			HStack(h, { gap: "2", wrap: true, className: "shrink-0" }).children(
				Button(h, { size: "sm" }, [Icon(h, "PlusIcon", { size: 14 }), "Set up collector"]).on(
					"click",
					inputs.onOpenInstall,
				),
				LinkButton(h, { variant: "outline", size: "sm", href: docsUrl(config.docs) }, [
					Icon(h, "BookBookmarkIcon", { size: 14 }),
					"Setup docs",
					Icon(h, "ExternalLinkIcon", { size: 12 }),
				]).attrs({ target: "_blank", rel: "noopener noreferrer" }),
			),
		),
		// Step-by-step collector troubleshooting checks
		VStack(h, { gap: "3", className: "py-4" }).children(
			Typography(h, { size: "2xs", tone: "muted", weight: "medium", as: "div" }).children(
				"Quick checks",
			),
			VStack(h, { gap: "3" }).children(Arr.map(config.steps, (step, index) => StepRow(h, step, index))),
		),
		// Direct deep-links to debug inside Maple
		VStack(h, { gap: "2.5", className: "py-4" }).children(
			Typography(h, { size: "2xs", tone: "muted", weight: "medium", as: "div" }).children(
				"Verify in Maple",
			),
			h.div
				.class("grid grid-cols-1 gap-2 sm:grid-cols-2")
				.children(Arr.map(verifyLinks, (item) => VerifyLinkCard(h, item))),
		),
		// Expected OTel metric names
		HStack(h, { gap: "2", align: "center", wrap: true, className: "py-3.5" }).children(
			Typography(h, { size: "2xs", tone: "subtle", className: "shrink-0" }).children(
				"Expected metrics:",
			),
			...Arr.map(config.expectedMetrics, (name) =>
				InlineCode(h, { size: "2xs", tone: "muted" }).key(name).children(name),
			),
		),
	)
}
