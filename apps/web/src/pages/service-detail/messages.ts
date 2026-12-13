// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/services/$serviceName`'s messages, and the Commands that answer with them. */
import { DeploymentsTag } from "../../queries/deployments"
import { Command, UiSchema } from "effect/ui"
import * as Chart from "@maple/views/charts/chart"
import { LinkedCursorMessage } from "@maple/views/charts/linked-cursor"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { FrameScope } from "@maple/views/kit/profiles/ProfileFlamegraph"
import { Effect, Schema } from "effect"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { RetryTags, ServiceDetailTag } from "../../queries/service-detail"
import { SortTable } from "./data"
import { ServiceTab } from "./derive"
import { ENDPOINT_FILTERS } from "./derive-api"
import { PROFILE_DIMENSIONS } from "./profile-filters"

export const RetryTarget = Schema.Literals([
	"Overview",
	"Operations",
	"Dependencies",
	"Endpoints",
	"ApiOverview",
	"StatusBreakdown",
	"EndpointSeries",
	"Profile",
	"Issues",
	"Deploys",
	"DeployPeek",
	"EndpointPeek",
])
export type RetryTarget = typeof RetryTarget.Type

export const ServiceDetailMessage = UiSchema.TaggedEnum({
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	/** A read's Try again: it asks that read again. */
	ClickedRetry: { target: RetryTarget },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	PickedEnvironment: { value: Schema.String },
	ClickedTab: { tab: ServiceTab },
	ClickedToggleDeploys: {},
	ClickedMoreSnapshots: {},
	ClickedSort: { table: SortTable, key: Schema.String },
	/** An Operations or API row: the span name's spans in /traces. */
	ClickedOperation: { spanName: Schema.String },
	/** A Dependencies row: the service's spans to that target in /traces. */
	ClickedDependency: { whereClause: Schema.String },
	/** "Show anyway" / "Hide" on a collapsed API group. */
	ClickedToggleEndpointGroup: { kind: Schema.String },
	/** The URL's endpoint sits in a collapsed group: the group opens so its row shows. */
	OpenedPeekedGroup: { kind: Schema.String },
	/** An API row: its drawer (`?endpoint=`). */
	ClickedEndpoint: { spanName: Schema.String },
	ClickedEndpointFilter: { filter: Schema.Literals(ENDPOINT_FILTERS) },
	ChangedEndpointQuery: { value: Schema.String },
	ClickedClearEndpointFilters: {},
	/** The drawer's up/down: the next or previous row of the table. */
	SteppedEndpoint: { step: Schema.Literals([1, -1]) },
	ClosedEndpoint: {},
	/** A deploy row or the callout: its drawer (`?deploy=`). */
	ClickedDeploy: { sha: Schema.String, environment: Schema.String },
	ClosedDeploy: {},
	/** The URL names a drawer the settled data cannot show: it leaves the URL. */
	ClearedStaleDrawer: { param: Schema.Literals(["endpoint", "deploy"]) },
	GotChart: { chartId: Schema.String, message: Chart.Message },
	GotLinkedCursor: { message: LinkedCursorMessage },
	PickedProfileScope: { scope: FrameScope },
	/** The Profiles tab's sample type picker: one row of the window's types. */
	PickedProfileType: { sampleType: Schema.String, sampleUnit: Schema.String },
	/** A Profiles filter select; an empty value is every process, pod or thread. */
	PickedProfileFilter: { dimension: Schema.Literals(PROFILE_DIMENSIONS), value: Schema.String },
	/** The attribute box once typing pauses: `key=value`, or empty for none. */
	ChangedProfileAttribute: { value: Schema.String },
	/** The URL's attribute text, each time it changes: Back or a shared link can change it. */
	ReadProfileAttribute: { value: Schema.String },
	ClickedClearProfileFilters: {},
})
export type ServiceDetailMessage = typeof ServiceDetailMessage.Type

/** How long Reload shows its spinner. */
export const CompleteServiceDetailReloadSpin = Command.make(
	"service-detail/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), ServiceDetailMessage.CompletedReloadSpin({ version })),
)

/** Reload: every windowed read asks again (a custom range's window cannot move). */
export class RefreshServiceDetail extends Command.Service<RefreshServiceDetail>()("service-detail/Refresh", {
	invalidates: () => [ServiceDetailTag, DeploymentsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A Try again: the one read that failed asks again. */
export class RetryServiceDetail extends Command.Service<RetryServiceDetail>()("service-detail/Retry", {
	args: { target: RetryTarget },
	// The drawer's charts may read the tab's series: its retry asks that read again too.
	invalidates: ({ target }) =>
		target === "EndpointPeek" ? [RetryTags.EndpointPeek, RetryTags.EndpointSeries] : [RetryTags[target]],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
