// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Cloud page's messages, and Try again. */
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { CloudSecurityTag } from "../../../queries/security-cloud"

/** The filters a select sets; the search is typed and applied on Enter. */
export const SelectFilter = Schema.Literals(["status", "severity", "provider", "source", "account", "region"])
export type SelectFilter = typeof SelectFilter.Type

export const CloudMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedLoadMore: {},
	ChangedFilter: { filter: SelectFilter, value: Schema.String },
	ChangedSearchText: { value: Schema.String },
	SubmittedSearch: {},
	ClearedSearch: {},
	ClickedClearFilters: {},
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type CloudMessage = typeof CloudMessage.Type

/** Try again: the clock, the overview and the screen's own read, again. */
export class RetryCloud extends Command.Service<RetryCloud>()("securityCloud/Retry", {
	invalidates: () => [CloudSecurityTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
