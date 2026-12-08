// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/users`' messages, and the Commands that answer with them. */
import { Command, UiSchema } from "effect/ui"
import { FilterSectionsMessage, ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import * as Chart from "@maple/views/charts/chart"
import { RELOAD_SPIN, SEARCH_DEBOUNCE } from "@maple/views/data/timing.helpers"
import { Effect, Schema } from "effect"
import { TimeSearchPatch } from "../../kit/TimeRangePicker"
import { RetentionInterval, UsersTag } from "../../queries/users"

/** The analytics view's two plots, each with its own chart Model. */
export const AnalyticsChartName = Schema.Literals(["active", "lifecycle"])

export const UsersListMessage = UiSchema.TaggedEnum({
	ChangedQuery: { value: Schema.String },
	/** The URL's `q` now (Back, a shared link): the typed draft follows it unless it already says it. */
	ReadUrlQuery: { q: Schema.String },
	CompletedQueryDebounce: { generation: Schema.Number },
	ClickedClearQuery: {},
	/** `null` lists users, `group` one row per group. */
	ClickedGroupBy: { groupBy: Schema.NullOr(Schema.Literal("group")) },
	ToggledErrors: {},
	ToggledReplay: {},
	ToggledNamespace: { name: Schema.String },
	ToggledGroup: { name: Schema.String },
	ToggledService: { name: Schema.String },
	ClickedClearFilters: {},
	/** The filtered empty state's clear: the search and the typed draft go too. */
	ClickedClearSearchAndFilters: {},
	ClickedClearNamespacePin: {},
	ClickedResetTimeRange: {},
	/** The empty directory's way out of a quiet window. */
	ClickedWidenRange: {},
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedRetry: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	RejectedTimeRange: { maxRangeSeconds: Schema.Number },
	GotFilterSections: { message: FilterSectionsMessage },
	ReadRememberedSections: { remembered: Schema.Record(Schema.String, Schema.Boolean) },
	/** The filter rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
	GotChartMessage: { chart: AnalyticsChartName, message: Chart.Message },
	PickedRetentionInterval: { interval: RetentionInterval },
	PickedLifecycleInterval: { interval: RetentionInterval },
})
export type UsersListMessage = typeof UsersListMessage.Type

/** The search box's 300 ms debounce. */
export const DebounceUsersQuery = Command.make(
	"users/DebounceQuery",
	{ args: { generation: Schema.Number } },
	({ generation }) =>
		Effect.as(Effect.sleep(SEARCH_DEBOUNCE), UsersListMessage.CompletedQueryDebounce({ generation })),
)

/** How long Reload shows its spinner. */
export const CompleteUsersReloadSpin = Command.make(
	"users/CompleteReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), UsersListMessage.CompletedReloadSpin({ version })),
)

/** The rail's remembered section states, read on entry. */
export const ReadUsersFilterSections = () =>
	ReadRememberedFilterSections.make({}).pipe(
		Command.map((remembered) => UsersListMessage.ReadRememberedSections({ remembered })),
	)

/** Try again and Reload: every users read refetches. */
export class RefreshUsers extends Command.Service<RefreshUsers>()("users/Refresh", {
	invalidates: () => [UsersTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
