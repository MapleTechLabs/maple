import * as HoverCard from "@maple/views/ui/hover-card"
import { ChartEnvMessages } from "@maple/views/charts/chart-env"
import { RequestMode } from "@maple/views/data/keyed"
import * as Policy from "@maple/domain/policy"
import { V2UptimeMonitor } from "@maple/domain/http/v2"
import { ServiceSourceMaps } from "../../kit/source-maps"
import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Chart from "@maple/views/charts/chart"
import { LoadFailure } from "@maple/views/data/load-failure"
import * as ProfileFlamegraph from "@maple/views/profiles/profile-flamegraph"
import * as CopyButton from "@maple/views/ui/copy-button"
import * as Select from "@maple/views/ui/select"
import { ServiceRuntime } from "../../kit/service-runtimes"
import * as TimeRangePicker from "../../kit/time-range-picker"
import { ServiceTab } from "./derive"
import { ENDPOINT_FILTERS } from "./derive-api"
import * as DeployPeek from "./deploy-peek/message"
import * as EndpointPeek from "./endpoint-peek/message"
import {
	ApiBucket,
	ApiOverview,
	DependencyBundle,
	Endpoint,
	Operation,
	SortTable,
	StatusRow,
} from "./model-tabs"
import { Issue, OverviewData, RefinementPoint, ServiceProfile, Usage, Workload } from "./model"
import { ServiceDeploys } from "./model-deploys"
import { Commit, CommitFailure } from "../../kit/service-metrics/points"

/** The reads that can be retried from their error state. */
export const RetryTarget = Schema.Literals([
	"Overview",
	"Operations",
	"Dependencies",
	"Endpoints",
	"ApiOverview",
	"StatusBreakdown",
	"Profile",
	"Issues",
	"Deploys",
])
export type RetryTarget = typeof RetryTarget.Type

const result = <A extends Schema.Top>(schema: A) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

export const Message = defineMessageUnion({
	CompletedResolveClock: { nowMs: Schema.Number, mode: RequestMode },
	CompletedFetchOverview: result(OverviewData),
	CompletedFetchRefinement: result(Schema.Array(RefinementPoint)),
	CompletedFetchOperations: result(Schema.Array(Operation)),
	CompletedFetchEndpoints: result(Schema.Array(Endpoint)),
	CompletedFetchApiOverview: result(ApiOverview),
	CompletedFetchEndpointSeries: result(Schema.Array(ApiBucket)),
	CompletedFetchStatusBreakdown: result(Schema.Array(StatusRow)),
	CompletedFetchIssues: result(Schema.Array(Issue)),
	CompletedFetchDeploys: result(ServiceDeploys),
	CompletedFetchUsage: result(Usage),
	/** The session's grants come with the list: only `uptime_monitors:manage` is offered a new monitor. */
	CompletedFetchUptimeMonitors: {
		...result(Schema.Array(V2UptimeMonitor)),
		grants: Schema.Array(Policy.PermissionName),
	},
	CompletedFetchSourceMaps: result(ServiceSourceMaps),
	CompletedFetchWorkloads: result(Schema.Array(Workload)),
	CompletedFetchRuntimes: result(Schema.Array(ServiceRuntime)),
	CompletedFetchDependencies: result(DependencyBundle),
	CompletedFetchProfile: result(ServiceProfile),
	GotFlamegraphMessage: { message: ProfileFlamegraph.Message },
	GotProfileSnippetCopyMessage: { message: CopyButton.Message },
	CompletedFetchCommit: { sha: Schema.String, result: Schema.Result(Commit, CommitFailure) },
	CompletedMountLinkedCursor: {},
	SelectedChartRange: { startMs: Schema.Number, endMs: Schema.Number },
	...ChartEnvMessages,
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: { target: RetryTarget },
	ClickedResetTimeRange: {},
	ClickedTab: { tab: ServiceTab },
	ClickedToggleDeploys: {},
	ClickedSort: { table: SortTable, key: Schema.String },
	/** An Operations or API row: the span name's spans in /traces. */
	ClickedOperation: { spanName: Schema.String },
	/** A Dependencies row: the service's spans to that target in /traces. */
	ClickedDependency: { whereClause: Schema.String },
	/** "Show anyway" / "Hide" on a collapsed API group. */
	ClickedToggleEndpointGroup: { kind: Schema.String },
	/** An API row: its drawer (`?endpoint=`). */
	ClickedEndpoint: { spanName: Schema.String },
	ClickedEndpointFilter: { filter: Schema.Literals(ENDPOINT_FILTERS) },
	ChangedEndpointQuery: { value: Schema.String },
	ClickedClearEndpointFilters: {},
	GotEndpointPeekMessage: { message: EndpointPeek.Message },
	/** A deploy row or the callout: its drawer (`?deploy=`). */
	ClickedDeploy: { sha: Schema.String, environment: Schema.String },
	GotDeployPeekMessage: { message: DeployPeek.Message },
	GotEnvironmentSelectMessage: { message: Select.Message },
	GotTimePickerMessage: { message: TimeRangePicker.Message },
	GotChartMessage: { chartId: Schema.String, message: Chart.Message },
	GotMarkerCardMessage: { message: HoverCard.Message },
})
export type Message = typeof Message.Type
