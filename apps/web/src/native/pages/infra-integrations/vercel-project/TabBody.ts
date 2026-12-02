// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel project page's active tab (Effect UI), as the Foldkit page's `tabBody`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type {
	VercelAiGatewayResponse,
	VercelDeploymentSummary,
	VercelInfraBreakdownRow,
	VercelInfraDependency,
	VercelInfraFunction,
	VercelInfraFunctionBucket,
	VercelInfraLatencyBucket,
	VercelInfraProjectDetailResponse,
	VercelInfraRequestBucket,
	VercelIntegrationStatus,
	VercelSpeedInsightsResponse,
	VercelWebAnalyticsResponse,
} from "@maple/domain/http"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type * as Chart from "@maple/views/kit/charts/Chart"
import type { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../../../data/time-range"
import { seriesInput } from "../../../../page/infra-integrations/vercel/data"
import { fillBuckets, zeroRequestBucket } from "../../../../page/infra-integrations/vercel/list-model"
import {
	projectDeployCommits,
	projectDeploySignals,
	zeroFunctionBucket,
} from "../../../../page/infra-integrations/vercel/project-signals"
import { type Clock, fillAiSeries } from "../../../../page/infra-integrations/vercel/view-parts"
import type { TimeSearch } from "../../../../page/kit/view-tabs"
import type { InfraVercelProjectSearch, VercelBreakdownBy } from "../../../../route/search"
import { failureOf, valueOf } from "../../infra/kit/results"
import { AiGatewayEmpty, AiGatewayLoading, AiGatewayPanel } from "../vercel-kit/AiGateway"
import { DrainNotice } from "../vercel-kit/Parts"
import { BuildsSection, FunctionsSection, ReadSection, type SectionRead } from "../vercel-kit/Sections"
import { DependenciesSection, SpeedInsightsSection, WebAnalyticsSection } from "../vercel-kit/UserSections"
import { FunctionSignals } from "./FunctionSignals"
import { breakdownByOf, requestFilterOf, tabOf } from "./reads"
import { RegressionCallout, RequestScope, Signals, SignalsLoading } from "./TrafficSignals"
import { BreakdownPanel, TopErrors } from "./TrafficTables"

type H<M> = Html.H<M>
type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>
type Content<M> = View.Content<M> | null

export type TabReads = Readonly<{
	status: Read<VercelIntegrationStatus>
	buckets: Read<ReadonlyArray<VercelInfraRequestBucket>>
	latency: Read<ReadonlyArray<VercelInfraLatencyBucket>>
	breakdown: Read<ReadonlyArray<VercelInfraBreakdownRow>>
	detail: Read<VercelInfraProjectDetailResponse>
	deployments: Read<ReadonlyArray<VercelDeploymentSummary>>
	aiGateway: Read<VercelAiGatewayResponse>
	functions: Read<ReadonlyArray<VercelInfraFunction>>
	functionSeries: Read<ReadonlyArray<VercelInfraFunctionBucket>>
	dependencies: Read<ReadonlyArray<VercelInfraDependency>>
	speedInsights: Read<VercelSpeedInsightsResponse>
	webAnalytics: Read<VercelWebAnalyticsResponse>
}>

export type TabMessages<M> = Readonly<{
	onChart: (chartId: string, message: Chart.Message) => M
	onLinkedCursor: (message: LinkedCursorMessage) => M
	onRetryRequests: M
	onRetryDetail: M
	onRetryBreakdown: M
	onRetryDeployments: M
	onRetryAiGateway: M
	onRetryFunctions: M
	onRetryFunctionSeries: M
	onRetryDependencies: M
	onRetrySpeedInsights: M
	onRetryWebAnalytics: M
	onBreakdownBy: (by: VercelBreakdownBy) => M
	onBreakdownStatus: (status: "4xx" | "5xx" | null) => M
	onBreakdownRow: (value: string | null) => M
	onFunctionRoute: (route: string | null) => M
	onDependencyHost: (host: string | null) => M
	onVitalsRow: (by: "route" | "device", value: string | null) => M
	onVisitsRow: (by: "page" | "referrer" | "country", value: string | null) => M
}>

export type TabBodyInputs<M> = Readonly<{
	projectId: string
	search: typeof InfraVercelProjectSearch.Type
	window: TimeWindow | null
	reads: TabReads
	/** Null until the chart runtime and theme are in. */
	theme: ThemeColors | null
	charts: Readonly<Record<string, Chart.Model>>
	edgeP95Ms: number | null
	time: TimeSearch
	clock: Clock
	serviceMapHref: string
	messages: TabMessages<M>
}>

const sectionRead = <A, M>(read: Read<A>, onRetry: M): SectionRead<A, M> => ({
	value: valueOf(read),
	failure: failureOf(read),
	onRetry,
})

const isRefreshing = <A>(read: Read<A>) => AsyncResult.isSuccess(read) && read.waiting

/** The regression callout over the linked strips; a skeleton until the series and the theme are in. */
const TrafficSignals = <M>(h: H<M>, inputs: TabBodyInputs<M>): ReadonlyArray<Content<M>> => {
	const { reads, messages } = inputs
	const failure = failureOf(reads.buckets) ?? failureOf(reads.latency)
	if (failure !== null)
		return [
			ErrorState(h, {
				failure,
				title: "Couldn't load this project's requests",
				onRetry: messages.onRetryRequests,
			}),
		]
	const status = valueOf(reads.status)
	const raw = valueOf(reads.buckets)
	const filter = requestFilterOf(inputs.search)
	// The latency read waits for the status; without the trace drain there is none to wait for, and
	// none is read while a breakdown filter narrows the requests (traces carry no log attributes).
	const hasLatency = (status === null || status.tracesEnabled) && filter === null
	const latency = hasLatency ? valueOf(reads.latency) : null
	if (raw === null || inputs.window === null || (hasLatency && latency === null) || inputs.theme === null)
		return [SignalsLoading(h)]
	const series = seriesInput(inputs.window)
	const buckets = fillBuckets(raw, series, zeroRequestBucket)
	const deploys = projectDeploySignals(buckets, valueOf(reads.deployments) ?? [], series)
	const regression = deploys.regressions[deploys.regressions.length - 1]
	return [
		regression === undefined ? null : RegressionCallout(h, regression, inputs.projectId),
		RequestScope(h, filter, messages.onBreakdownRow(null)),
		Signals(h, {
			buckets,
			latency,
			deploys,
			edgeP95Ms: inputs.edgeP95Ms,
			isWaiting: isRefreshing(reads.buckets),
			theme: inputs.theme,
			timeZone: inputs.clock.timeZone,
			charts: inputs.charts,
			onChart: messages.onChart,
			onLinkedCursor: messages.onLinkedCursor,
		}),
	]
}

const ErrorLogs = <M>(h: H<M>, inputs: TabBodyInputs<M>): ReadonlyArray<Content<M>> => {
	const failure = failureOf(inputs.reads.detail)
	if (failure !== null)
		return [
			ErrorState(h, {
				failure,
				title: "Couldn't load error logs",
				onRetry: inputs.messages.onRetryDetail,
			}),
		]
	const detail = valueOf(inputs.reads.detail)
	return detail === null
		? []
		: [
				TopErrors(h, {
					errors: detail.errors,
					capped: detail.errorLogsCapped,
					sampled: detail.errorLogsSampled,
					projectId: inputs.projectId,
					time: inputs.time,
					clock: inputs.clock,
				}),
			]
}

const Traffic = <M>(h: H<M>, inputs: TabBodyInputs<M>): ReadonlyArray<Content<M>> => {
	const status = valueOf(inputs.reads.status)
	const { messages } = inputs
	return [
		status === null || status.logsEnabled
			? null
			: DrainNotice(h, {
					lead: "Logs are off.",
					text: "Requests, status codes, cache hits and error logs come from the logs drain.",
					actionLabel: "Forward logs",
				}),
		...TrafficSignals(h, inputs),
		BreakdownPanel(h, {
			by: breakdownByOf(inputs.search),
			status: inputs.search.status,
			filter: requestFilterOf(inputs.search),
			read: inputs.reads.breakdown,
			onBy: messages.onBreakdownBy,
			onStatus: messages.onBreakdownStatus,
			onRow: messages.onBreakdownRow,
			onRetry: messages.onRetryBreakdown,
		}),
		...ErrorLogs(h, inputs),
	]
}

const Functions = <M>(
	h: H<M>,
	inputs: TabBodyInputs<M>,
	tracesEnabled: boolean,
): ReadonlyArray<Content<M>> => {
	const { reads, messages, search } = inputs
	const raw = valueOf(reads.functionSeries)
	return [
		...(tracesEnabled
			? FunctionSignals(h, {
					route: search.route,
					host: search.host,
					buckets:
						raw === null || inputs.window === null
							? null
							: fillBuckets(raw, seriesInput(inputs.window), zeroFunctionBucket),
					failure: failureOf(reads.functionSeries),
					isWaiting: isRefreshing(reads.functionSeries),
					deploys:
						inputs.window === null
							? []
							: projectDeployCommits(valueOf(reads.deployments) ?? [], inputs.window),
					theme: inputs.theme,
					timeZone: inputs.clock.timeZone,
					charts: inputs.charts,
					onChart: messages.onChart,
					onLinkedCursor: messages.onLinkedCursor,
					onClearRoute: messages.onFunctionRoute(null),
					onClearHost: messages.onDependencyHost(null),
					onRetry: messages.onRetryFunctionSeries,
				})
			: []),
		FunctionsSection(h, {
			read: sectionRead(reads.functions, messages.onRetryFunctions),
			tracesEnabled,
			select: { route: search.route, onSelect: (route) => messages.onFunctionRoute(route) },
		}),
		DependenciesSection(h, {
			read: sectionRead(reads.dependencies, messages.onRetryDependencies),
			tracesEnabled,
			serviceMapHref: inputs.serviceMapHref,
			select: { host: search.host, onSelect: (host) => messages.onDependencyHost(host) },
		}),
	]
}

const Users = <M>(h: H<M>, inputs: TabBodyInputs<M>, status: VercelIntegrationStatus | null) => {
	const { reads, messages, search } = inputs
	return [
		SpeedInsightsSection(h, {
			read: sectionRead(reads.speedInsights, messages.onRetrySpeedInsights),
			enabled: status?.speedInsightsEnabled ?? true,
			pick: {
				picked:
					search.vitalsBy === undefined || search.vitalsValue === undefined
						? null
						: { by: search.vitalsBy, value: search.vitalsValue },
				onPick: messages.onVitalsRow,
			},
		}),
		WebAnalyticsSection(h, {
			read: sectionRead(reads.webAnalytics, messages.onRetryWebAnalytics),
			enabled: status?.webAnalyticsEnabled ?? true,
			compact: false,
			pick: {
				picked:
					search.visitsBy === undefined || search.visitsValue === undefined
						? null
						: { by: search.visitsBy, value: search.visitsValue },
				onPick: messages.onVisitsRow,
			},
		}),
	]
}

const AiGatewaySection = <M>(h: H<M>, inputs: TabBodyInputs<M>, enabled: boolean) =>
	ReadSection(h, {
		title: "AI Gateway",
		hint: "requests this project made through Vercel AI Gateway",
		read: sectionRead(inputs.reads.aiGateway, inputs.messages.onRetryAiGateway),
		off: enabled
			? null
			: {
					lead: "AI Gateway is off.",
					text: "Turn on the AI Gateway drain to see this project's model spend, tokens and errors.",
				},
		failure: "Couldn't load AI Gateway usage",
		loading: () => [AiGatewayLoading(h)],
		body: (data) =>
			data.summary.requests === 0
				? [AiGatewayEmpty(h, true)]
				: [
						AiGatewayPanel(h, {
							data,
							timeseries: fillAiSeries(data.timeseries, inputs.window),
							projectNames: new Map(),
							time: inputs.time,
							charts: {
								charts: inputs.charts,
								theme: inputs.theme,
								timeZone: inputs.clock.timeZone,
								nowMs: inputs.clock.nowMs,
								onChart: inputs.messages.onChart,
							},
						}),
					],
	})

export const TabBody = <M>(h: H<M>, inputs: TabBodyInputs<M>): ReadonlyArray<Content<M>> => {
	const status = valueOf(inputs.reads.status)
	switch (tabOf(inputs.search)) {
		case "traffic":
			return Traffic(h, inputs)
		case "functions":
			return Functions(h, inputs, status?.tracesEnabled ?? true)
		case "builds":
			return [
				BuildsSection(h, {
					read: sectionRead(inputs.reads.deployments, inputs.messages.onRetryDeployments),
					clock: inputs.clock,
					projectName: null,
				}),
			]
		case "users":
			return Users(h, inputs, status)
		case "aiGateway":
			return [AiGatewaySection(h, inputs, status?.aiGatewayEnabled ?? true)]
	}
}
