// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Prometheus and WarpStream's flow steps (Effect UI), as `page/integrations/view-flow-prometheus`:
 * the endpoint form and its probe, naming the target, and Go live's checks.
 */
import type { Html } from "@effect/ui/html"
import type { V2ScrapeTarget } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr, String as Str } from "effect"
import { catalogEntry } from "../../../../page/integrations/catalog"
import { diagnoseScrapeError } from "../../../../page/integrations/scrape-error-diagnosis"
import {
	connectionTabItem,
	FlowColumns,
	FlowRail,
	type RailItem,
	StatusRow,
	StepCard,
} from "../../../kit/ConnectFlow"
import { SunkenBox, WhereToFind } from "../../../kit/ConnectFlowParts"
import { authField, credentialFields, textField } from "./prometheus-dialogs"
import {
	flowTargetOf,
	isChoiceSaved,
	type ProbeState,
	probeStateOf,
	type ScrapeIntegration,
} from "./prometheus-flow"
import {
	hostnameOf,
	isFormValid,
	parsedInterval,
	PrometheusCardMessage as Msg,
	type PrometheusCardModel,
} from "./prometheus-model"

type H = Html.H<Msg>

type Copy = Readonly<{
	label: string
	title: string
	intro: string
	placeholder: string
	urlHint: string
	reads: ReadonlyArray<RailItem>
	trust: string
	timeNote: string
}>

const COPY = {
	prometheus: {
		label: "Prometheus",
		title: "Point Maple at your metrics endpoint",
		intro: "Any exporter that serves the Prometheus text format or OpenMetrics works: node_exporter, a /metrics route in your app, or a federated Prometheus. Maple scrapes it over the public internet.",
		placeholder: "https://metrics.example.com:9100/metrics",
		urlHint: "Include the path. http and https both work.",
		reads: [
			{
				icon: "GlobeIcon",
				title: "One HTTP GET per scrape interval",
				detail: "Against the URL you enter, with the auth you pick",
			},
			{
				icon: "ChartLineIcon",
				title: "Samples, stored as OpenTelemetry metrics",
				detail: "Under the service name you choose next",
			},
			{ icon: "ClockIcon", title: "Every 5 to 300 seconds", detail: "15 seconds unless you change it" },
		],
		trust: "Read-only: nothing is written back. Remove the source or rotate the token to stop scrapes at any time.",
		timeNote: "Takes about 1 minute",
	},
	warpstream: {
		label: "WarpStream",
		title: "Scrape your cluster's metrics endpoint",
		intro: "WarpStream serves Prometheus metrics in two places: a hosted endpoint per virtual cluster, and each Agent's own /metrics. Maple scrapes either one as a Prometheus target.",
		placeholder: "https://api.warpstream.com/api/v1/monitoring/prometheus/virtual_clusters/vci_...",
		urlHint:
			"The hosted endpoint needs Basic auth with the username prometheus and an Agent key as the password.",
		reads: [
			{
				icon: "ChartLineIcon",
				title: "Every warpstream_ metric the endpoint serves",
				detail: "Consumer lag, request latency, object-store health",
			},
			{
				icon: "ClockIcon",
				title: "Every 30 to 60 seconds is enough",
				detail: "Set the interval on the next step",
			},
		],
		trust: "A read-only Agent key can only read metrics. Revoke it in WarpStream to stop scrapes at any time.",
		timeNote: "Takes about 2 minutes",
	},
} satisfies Readonly<Record<ScrapeIntegration, Copy>>

export const docsOf = (integration: ScrapeIntegration) => {
	const href = catalogEntry(integration).docsUrl
	return href === undefined ? null : { label: `${COPY[integration].label} docs`, href }
}

export const ReadsRail = (h: H, integration: ScrapeIntegration) =>
	FlowRail(h, {
		eyebrow: "What Maple reads",
		items: COPY[integration].reads,
		trust: COPY[integration].trust,
		timeNote: COPY[integration].timeNote,
		docs: docsOf(integration),
	})

export const ShowsUpRail = (h: H, integration: ScrapeIntegration) =>
	FlowRail(h, {
		eyebrow: "Where it shows up",
		items: [
			{
				icon: "ChartLineIcon",
				title: "Metrics explorer",
				detail: "Next to your OpenTelemetry metrics",
			},
			{
				icon: "GridIcon",
				title: "Dashboards and alerts",
				detail: "Chart any scraped metric or alert when a scrape fails",
			},
			connectionTabItem("Sync now, Edit data, Disconnect"),
		],
		docs: docsOf(integration),
	})

const Muted = (h: H) => Typography(h, { size: "xs", tone: "muted", as: "p" })

const bulletsClass = "list-disc pl-4 text-xs text-muted-foreground"

/** WarpStream's two endpoints and where each one's URL and key come from. */
const WarpstreamGuide = (h: H) =>
	SunkenBox(h, { gap: "2" }).children(
		Heading(h, { level: 3, variant: "subsection" }).children("Where to find it in WarpStream"),
		VStack(h, { gap: "1.5", as: "ul", className: bulletsClass }).children(
			h.li.children(
				"Hosted endpoint (recommended): copy the virtual cluster ID (",
				InlineCode(h).children("vci_..."),
				") from the WarpStream console and put it at the end of the URL. No network changes.",
			),
			h.li.children(
				"Under Agent Keys, create a read-only key for the cluster. Pick Basic auth with the username ",
				InlineCode(h).children("prometheus"),
				" and the key as the password.",
			),
			h.li.children(
				"Agent /metrics: each Agent serves ",
				InlineCode(h).children(":8080/metrics"),
				" in your VPC. It only works if Maple can reach it from the internet.",
			),
		),
	)

const FailedRow = (h: H, integration: ScrapeIntegration, target: V2ScrapeTarget | null, error: string) => {
	const diagnosis = diagnoseScrapeError(error, "prometheus")
	return StatusRow(
		h,
		{
			tone: "error",
			text: diagnosis === null ? "The probe failed." : `${diagnosis.title}. ${diagnosis.summary}`,
		},
		[
			h.pre
				.class(
					"overflow-x-auto rounded-md bg-surface-sunken p-3 font-mono text-xs text-severity-error whitespace-pre-wrap [overflow-wrap:anywhere]",
				)
				.children(error),
			diagnosis !== null &&
				diagnosis.fixes.length > 0 &&
				VStack(h, { gap: "1.5" }).children(
					Typography(h, { size: "xs", weight: "medium" }).children("How to fix it"),
					VStack(h, { gap: "1", as: "ul", className: bulletsClass }).children(
						Arr.map(diagnosis.fixes, (fix) => h.li.children(fix)),
					),
				),
			integration !== "prometheus" &&
				Muted(h).children(
					"Agents only reachable inside your VPC? Run an OpenTelemetry Collector next to them and send to Maple instead.",
				),
			target !== null &&
				Button(h, { variant: "outline", size: "sm", className: "w-fit" }, ["Probe again"]).on(
					"click",
					Msg.ClickedProbe({ id: target.id }),
				),
		],
	)
}

const ProbeRow = (h: H, integration: ScrapeIntegration, target: V2ScrapeTarget | null, probe: ProbeState) => {
	switch (probe._tag) {
		case "Idle":
			return StatusRow(h, {
				tone: "idle",
				text: "Waiting for an endpoint URL. Maple probes it as soon as you save.",
			})
		case "Saving":
			return StatusRow(h, { tone: "working", text: "Saving the target." })
		case "Probing":
			return StatusRow(h, {
				tone: "working",
				text: `Probing ${target === null ? "the endpoint" : hostnameOf(target.url)}.`,
				meta: target === null || target.auth_type === "none" ? "GET" : "GET with auth",
			})
		case "Ok":
			return StatusRow(h, {
				tone: "ok",
				text: `Endpoint works. ${target === null ? "It" : hostnameOf(target.url)} answered the probe.`,
			})
		case "Failed":
			return FailedRow(h, integration, target, probe.error)
	}
}

const TargetForm = (h: H) => h.form.class(vstackClass({ gap: "4" })).on("submit", Msg.SubmittedTargetForm())

export const ConnectStep = (
	h: H,
	integration: ScrapeIntegration,
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
) => {
	const target = flowTargetOf(model, targets)
	const copy = COPY[integration]
	const docs = docsOf(integration)
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "LinkIcon", title: copy.title, note: "Credentials encrypted at rest" }, [
				Muted(h).children(copy.intro),
				integration === "warpstream" && WarpstreamGuide(h),
				TargetForm(h).children(
					textField(h, model, {
						field: "url",
						id: "scrape-url",
						label: "Endpoint URL",
						placeholder: copy.placeholder,
						description: copy.urlHint,
						aside: docs === null ? undefined : WhereToFind(h, "Where to find this", docs.href),
					}),
					authField(h, model),
					credentialFields(h, model, targets),
					Button(
						h,
						{
							type: "submit",
							size: "sm",
							className: "w-fit",
							isLoading: model.isSaving,
							isDisabled: model.isSaving || Str.trim(model.form.url.value) === "",
						},
						[target === null ? "Save and probe" : "Save and probe again"],
					),
				),
			]),
			ProbeRow(h, integration, target, probeStateOf(model, target)),
		],
		ReadsRail(h, integration),
	)
}

/** Choose data: the name, service name and interval the probe-saved target runs with. */
export const ChooseStep = (
	h: H,
	integration: ScrapeIntegration,
	model: PrometheusCardModel,
	targets: ReadonlyArray<V2ScrapeTarget>,
) => {
	const target = flowTargetOf(model, targets)
	const saved = target !== null && isChoiceSaved(model, target)
	const form = model.form
	const service = Str.trim(form.serviceName.value) || Str.trim(form.name.value)
	return FlowColumns(
		h,
		[
			StepCard(h, { icon: "TagIcon", title: "Name this target" }, [
				Muted(h).children("How it shows up in Sources and on every metric it sends."),
				TargetForm(h).children(
					h.div.class("grid grid-cols-1 gap-4 @2xl/page:grid-cols-3").children(
						textField(h, model, {
							field: "name",
							id: "scrape-name",
							label: "Name",
							placeholder: "Node exporter prod",
						}),
						textField(h, model, {
							field: "serviceName",
							id: "scrape-service-name",
							label: "Service name",
							placeholder: Str.trim(form.name.value) || "my-api-server",
						}),
						textField(h, model, {
							field: "interval",
							id: "scrape-interval",
							label: "Scrape interval (seconds)",
							placeholder: "15",
							type: "number",
							min: "5",
							max: "300",
							error:
								parsedInterval(form) === null
									? "Use a whole number from 5 to 300."
									: undefined,
						}),
					),
					Muted(h).children(
						"Metrics appear under service.name ",
						InlineCode(h).children(service === "" ? "the target name" : service),
						". Interval is 5 to 300 seconds.",
					),
					Button(
						h,
						{
							type: "submit",
							size: "sm",
							className: "w-fit",
							isLoading: model.isSaving,
							isDisabled: model.isSaving || saved || !isFormValid(form),
						},
						[saved ? "Saved" : "Save"],
					),
				),
			]),
		],
		ReadsRail(h, integration),
	)
}
