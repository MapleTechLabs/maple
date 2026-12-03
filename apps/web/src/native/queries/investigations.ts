// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's investigations: the list's pages and the triage budget, as queries keyed by org. */
import { V2Investigation } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleApiV2Client, MapleInternalApiClient } from "../../platform/api-clients"

/** Every query of investigations; a create invalidates it. */
export const InvestigationsTag = Query.Tag("investigations")

/** How many rows one page of `investigations.list` asks for. */
export const INVESTIGATIONS_PAGE_SIZE = 100

/** One page of `investigations.list`. */
export const InvestigationPage = Schema.Struct({
	data: Schema.Array(V2Investigation),
	hasMore: Schema.Boolean,
	nextCursor: Schema.NullOr(Schema.String),
})
export type InvestigationPage = typeof InvestigationPage.Type

/** A page of the list: the first without a cursor, each "Load more" by the cursor before it. */
export class ListInvestigationsPage extends Query.Service<ListInvestigationsPage>()(
	"maple/ListInvestigationsPage",
	{
		args: { orgId: Schema.String, cursor: Schema.NullOr(Schema.String) },
		success: InvestigationPage,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InvestigationsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ cursor }) =>
					client.investigations
						.list({
							query:
								cursor === null
									? { limit: INVESTIGATIONS_PAGE_SIZE }
									: { limit: INVESTIGATIONS_PAGE_SIZE, cursor },
						})
						.pipe(
							Effect.mapBoth({
								onSuccess: (page) => ({
									data: page.data,
									hasMore: page.has_more,
									nextCursor: page.next_cursor,
								}),
								onFailure: toLoadFailure,
							}),
						),
		),
	)
}

/** `aiTriage.getSettings`, the fields the budget notice reads. */
export const TriageBudget = Schema.Struct({
	enabled: Schema.Boolean,
	ordinaryPaused: Schema.Boolean,
	priorityPaused: Schema.Boolean,
	pausedDimension: Schema.NullOr(Schema.Literals(["runs", "runs_reserved", "passes", "passes_reserved"])),
	resumesAt: Schema.NullOr(Schema.String),
})
export type TriageBudget = typeof TriageBudget.Type

/** Whether the daily budget has paused automatic triage. */
export class ReadTriageBudget extends Query.Service<ReadTriageBudget>()("maple/ReadTriageBudget", {
	args: { orgId: Schema.String },
	success: TriageBudget,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.aiTriage.getSettings().pipe(
					Effect.mapBoth({
						onSuccess: (settings) => ({
							enabled: settings.enabled,
							ordinaryPaused: settings.ordinaryPaused,
							priorityPaused: settings.priorityPaused,
							pausedDimension: settings.pausedDimension,
							resumesAt: settings.resumesAt,
						}),
						onFailure: toLoadFailure,
					}),
				),
		),
	)
}
