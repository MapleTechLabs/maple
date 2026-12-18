// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Automation tab's reads: the escalation policy, recent deliveries, the destinations and the grouping rules. */
import { Query } from "effect/ui"
import {
	AlertDestinationDocument,
	ErrorNotificationPolicyDocument,
	GroupingConfigDocument,
	IssueEscalationAttemptsResponse,
	IssueEscalationPolicyDocument,
} from "@maple/domain/http"
import { rowsToAlertDestinationDocuments } from "@maple/web-data/collections/alerts"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, Stream } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"
import { LiveArgs, liveRows, liveRowsSchema, orgLiveQuery, watchedRows } from "./live"

export const EscalationPolicyTag = Query.Tag("escalationPolicy")
export const EscalationAttemptsTag = Query.Tag("escalationAttempts")
export const EscalationDestinationsTag = Query.Tag("escalationDestinations")
export const GroupingRulesTag = Query.Tag("groupingRules")
export const ErrorNotificationPolicyTag = Query.Tag("errorNotificationPolicy")

const orgArgs = { orgId: Schema.String }

export class ReadEscalationPolicy extends Query.Service<ReadEscalationPolicy>()(
	"maple/ReadEscalationPolicy",
	{
		args: orgArgs,
		success: IssueEscalationPolicyDocument,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [EscalationPolicyTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.errors.getEscalationPolicy(), toLoadFailure),
		),
	)
}

export class ListRecentEscalations extends Query.Service<ListRecentEscalations>()(
	"maple/ListRecentEscalations",
	{
		args: orgArgs,
		success: IssueEscalationAttemptsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [EscalationAttemptsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				Effect.mapError(client.errors.listRecentEscalations({ query: { limit: 20 } }), toLoadFailure),
		),
	)
}

/** The alert destinations a rule can route to, newest edit first, live. */
export class ReadEscalationDestinations extends Query.StreamService<ReadEscalationDestinations>()(
	"maple/ReadEscalationDestinations",
	{
		args: orgArgs,
		success: Schema.Array(AlertDestinationDocument),
		tags: [EscalationDestinationsTag],
	},
) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			Stream.map(
				liveRows((q) =>
					q.from({ d: set.alertDestinations }).orderBy(({ d }) => d.updated_at, "desc"),
				),
				rowsToAlertDestinationDocuments,
			),
		),
	)
}

/** The same destinations, reporting `Unavailable` when the sync fails or stalls before any arrive. */
export class WatchEscalationDestinations extends Query.StreamService<WatchEscalationDestinations>()(
	"maple/WatchEscalationDestinations",
	{ args: LiveArgs, success: liveRowsSchema(AlertDestinationDocument) },
) {
	static readonly layer = this.toLayer(
		Effect.map(
			orgLiveQuery((set) =>
				Stream.map(
					liveRows((q) =>
						q.from({ d: set.alertDestinations }).orderBy(({ d }) => d.updated_at, "desc"),
					),
					rowsToAlertDestinationDocuments,
				),
			),
			(live) =>
				({ orgId, loadTimeoutMs }: { readonly orgId: string; readonly loadTimeoutMs: number }) =>
					watchedRows(`alert_destinations_v2:${orgId}`, loadTimeoutMs, live({ orgId })),
		),
	)
}

export class ReadGroupingRules extends Query.Service<ReadGroupingRules>()("maple/ReadGroupingRules", {
	args: orgArgs,
	success: GroupingConfigDocument,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [GroupingRulesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.errors.getGroupingRules(), toLoadFailure),
		),
	)
}

export class ReadErrorNotificationPolicy extends Query.Service<ReadErrorNotificationPolicy>()(
	"maple/ReadErrorNotificationPolicy",
	{
		args: orgArgs,
		success: ErrorNotificationPolicyDocument,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorNotificationPolicyTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.errors.getNotificationPolicy(), toLoadFailure),
		),
	)
}
