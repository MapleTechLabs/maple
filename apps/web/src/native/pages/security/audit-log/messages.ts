// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Security audit log's messages, and Try again. */
import { Command, UiSchema } from "@effect/ui"
import { Effect, Schema } from "effect"
import { AuditTrailTag } from "../../../queries/security-audit-log"

/** The filters a select sets; the actor is typed and applied on Enter. */
export const SelectFilter = Schema.Literals(["provider", "category", "outcome"])
export type SelectFilter = typeof SelectFilter.Type

export const AuditLogMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedLoadMore: {},
	ChangedFilter: { filter: SelectFilter, value: Schema.String },
	ChangedActorText: { value: Schema.String },
	SubmittedActor: {},
	ClearedActor: {},
	ClickedClearFilters: {},
	ToggledEvent: { id: Schema.String },
	/** The URL's filters changed: the open details belonged to the old list. */
	ChangedSearch: {},
	/** The rail's sheet below `lg` asked to close. */
	ClosedRailSheet: {},
})
export type AuditLogMessage = typeof AuditLogMessage.Type

/** Try again: the clock, the first page and the sources read again. */
export class RetryAuditLog extends Command.Service<RetryAuditLog>()("securityAuditLog/Retry", {
	invalidates: () => [AuditTrailTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
