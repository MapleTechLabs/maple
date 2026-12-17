// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/services`' messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import * as Chart from "@maple/views/charts/chart"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Effect, Schema } from "effect"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { DeploymentsTag } from "../../queries/deployments"
import { ServicesAnomaliesTag, ServicesFacetsTag, ServicesTag } from "../../queries/services"
import { ServicesSortKey } from "../../route/search"

/** The URL's facet filters, by their include param. */
export const Facet = Schema.Literals(["environments", "namespaces", "commitShas"])
export type Facet = typeof Facet.Type

export const FilterParam = Schema.Literals([
	"environments",
	"namespaces",
	"commitShas",
	"excludedEnvironments",
	"excludedNamespaces",
	"excludedCommitShas",
])
export type FilterParam = typeof FilterParam.Type

export const GroupBy = Schema.Literals(["namespace", "environment"])
export type GroupBy = typeof GroupBy.Type

export const ServicesListMessage = UiSchema.TaggedEnum({
	/** The URL's search now: a new one starts the keyboard focus over. */
	ReadRoute: { href: Schema.String },
	/** Back to the parked page: the window re-resolves and the open anomaly counts read again. */
	Revived: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetryFacets: {},
	ToggledFacetOption: { facet: Facet, name: Schema.String },
	ClickedOnlyFacetOption: { facet: Facet, name: Schema.String },
	ClickedExcludeFacetOption: { facet: Facet, name: Schema.String },
	ToggledHealthOption: { name: Schema.String },
	ClickedClearAllFilters: {},
	ClickedClearServiceFilters: {},
	ClickedGroupBy: { groupBy: GroupBy },
	/** A column head: sorts the rows inside each group. */
	ClickedSort: { key: ServicesSortKey },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	ClickedClearNamespacePin: {},
	RemovedFilterChip: { param: FilterParam },
	ClickedServiceRow: { serviceName: Schema.String, environment: Schema.String },
	/** A list key from the page: J / K / arrows, Enter, Escape. */
	PressedListKey: { key: Schema.String },
	CompletedScrollFocusedRow: {},
	/** A plain click on a service link: the link's alone, the row ignores it. */
	ClickedServiceLink: { url: Schema.String },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	GotSparkline: { slotId: Schema.String, message: Chart.Message },
	/** The copy badge on the commit card: the clipboard write, then the row opens with its toast. */
	ClickedCopyCommitSha: { sha: Schema.String, serviceName: Schema.String, environment: Schema.String },
	CompletedCopyCommitSha: { rowUrl: Schema.String, isCopied: Schema.Boolean },
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type ServicesListMessage = typeof ServicesListMessage.Type

/** How long Reload shows its spinner. */
export const CompleteServicesReloadSpin = Command.make(
	"services/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), ServicesListMessage.CompletedReloadSpin({ version })),
)

/** The rail's remembered section states, read on entry. */
export const ReadServicesFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => ServicesListMessage.ReadRememberedSections({ remembered })),
	)

/** The commit SHA copy; the row navigation waits on it. */
export const CopyServicesCommitSha = Command.make(
	"services/CopyCommitSha",
	{ args: { sha: Schema.String, rowUrl: Schema.String } },
	({ sha, rowUrl }) =>
		Effect.map(writeClipboard(sha), (isCopied) =>
			ServicesListMessage.CompletedCopyCommitSha({ rowUrl, isCopied }),
		),
)

/** Reload: the overview, sparklines and facets read again (a custom range's window cannot move). */
export class RefreshServices extends Command.Service<RefreshServices>()("services/Refresh", {
	invalidates: () => [ServicesTag, DeploymentsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The rail's Try again: the facets read again. */
export class RetryServicesFacets extends Command.Service<RetryServicesFacets>()("services/RetryFacets", {
	invalidates: () => [ServicesFacetsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Back to the parked page: the open anomaly counts' key never changes, so they ask again. */
export class RefreshServicesAnomalies extends Command.Service<RefreshServicesAnomalies>()(
	"services/RefreshAnomalies",
	{ invalidates: () => [ServicesAnomaliesTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
