/** The Agent feedback tab's reads: what agents reported about Maple, from every organization. */
import { Query } from "effect/ui"
import {
	AgentFeedbackImpact,
	AgentFeedbackKind,
	AgentFeedbackListResponse,
	AgentFeedbackStatus,
} from "@maple/domain/http"
import { OrgId } from "@maple/primitives"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Option, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"

/** The list's filters: what `agentFeedbackTriage.list` is asked for, the page aside. */
export const AgentFeedbackFilters = Schema.Struct({
	/** Absent lists open and done reports. */
	status: Schema.optionalKey(AgentFeedbackStatus),
	kind: Schema.optionalKey(AgentFeedbackKind),
	impact: Schema.optionalKey(AgentFeedbackImpact),
	search: Schema.optionalKey(Schema.String),
	organizationId: Schema.optionalKey(OrgId),
})
export type AgentFeedbackFilters = typeof AgentFeedbackFilters.Type

/** A report changed status, or Reload: the list starts again. */
export const AgentFeedbackTag = Query.Tag("agentFeedback")

/** The reports, newest first, a page at a time (Load more). */
export class ListAgentFeedback extends Query.InfiniteService<ListAgentFeedback>()("maple/ListAgentFeedback", {
	args: { orgId: Schema.String, filters: AgentFeedbackFilters },
	page: AgentFeedbackListResponse,
	items: (page: AgentFeedbackListResponse) => page.reports,
	key: (report) => report.id,
	cursor: Schema.String,
	next: (last: AgentFeedbackListResponse) => Option.fromNullOr(last.nextCursor),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentFeedbackTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ filters }, cursor) =>
					client.agentFeedbackTriage
						.list({
							query: { ...filters, ...(Option.isSome(cursor) && { cursor: cursor.value }) },
						})
						.pipe(Effect.mapError(toLoadFailure)),
		),
	)
}
