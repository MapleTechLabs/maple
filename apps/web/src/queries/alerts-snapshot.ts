// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Plain-HTTP `/v2` snapshot reads for the alerts lists while Electric sync is down:
 * rules (+ synthetic evaluation states), incidents, and destinations.
 */
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	AlertDestinationRowSchema,
	AlertIncidentRowSchema,
	AlertRuleRowSchema,
	AlertRuleStateRowSchema,
	v2AlertDestinationToRow,
	v2AlertIncidentToRow,
	v2AlertRuleToRow,
	v2AlertRuleToStateRow,
} from "@maple/web-data/collections/alerts"
import { Command, Query } from "effect/ui"
import { Number as Num, Array as Arr, Effect, Schema } from "effect"
import { MapleApiV2Client } from "../platform/api-clients"

/** The HTTP fallback's page size and ceiling (`LIST_LIMIT_MAX`, 20 pages). */
const FALLBACK_PAGE_SIZE = 100
const FALLBACK_MAX_PAGES = 20
const FALLBACK_TIMEOUT = "10 seconds"

interface CursorPage<A> {
	readonly data: ReadonlyArray<A>
	readonly has_more: boolean
	readonly next_cursor: string | null
}

/** Walks a cursor-paginated `/v2` list endpoint page by page up to `FALLBACK_MAX_PAGES`. */
const listAllPages = <A extends { readonly id: string }, E>(
	fetchPage: (query: {
		readonly limit: number
		readonly cursor?: string
	}) => Effect.Effect<CursorPage<A>, E>,
): Effect.Effect<ReadonlyArray<A>, E> => {
	const step = (
		cursor: string | null,
		page: number,
		read: ReadonlyArray<A>,
	): Effect.Effect<ReadonlyArray<A>, E> =>
		Effect.flatMap(
			fetchPage(
				cursor === null ? { limit: FALLBACK_PAGE_SIZE } : { limit: FALLBACK_PAGE_SIZE, cursor },
			),
			(response) => {
				const all = [...read, ...response.data]
				return !response.has_more ||
					response.next_cursor === null ||
					Num.increment(page) >= FALLBACK_MAX_PAGES
					? Effect.succeed(Arr.dedupeWith(all, (a, b) => a.id === b.id))
					: step(response.next_cursor, Num.increment(page), all)
			},
		)
	return step(null, 0, [])
}

const SnapshotArgs = { orgId: Schema.String, attempt: Schema.Number }

/** Tags invalidated by alert mutations and manual sync retries while HTTP fallback snapshots are active. */
export const AlertRulesSnapshotTag = Query.Tag("alert-rules-snapshot")
export const AlertIncidentsSnapshotTag = Query.Tag("alert-incidents-snapshot")
export const AlertDestinationsSnapshotTag = Query.Tag("alert-destinations-snapshot")

/** Re-reads any active HTTP fallback snapshots in place while keeping the last snapshot on screen. */
export class RefreshAlertsSnapshots extends Command.Service<RefreshAlertsSnapshots>()(
	"alertsHub/RefreshSnapshots",
	{
		args: {},
		invalidates: () => [AlertRulesSnapshotTag, AlertIncidentsSnapshotTag, AlertDestinationsSnapshotTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The `/v2` rules list plus synthetic state rows carrying `lastEvaluatedAt` / `lastEvaluationError`. */
export const AlertRulesSnapshotData = Schema.Struct({
	rules: Schema.Array(AlertRuleRowSchema),
	states: Schema.Array(AlertRuleStateRowSchema),
})
export type AlertRulesSnapshotData = typeof AlertRulesSnapshotData.Type

/** `alert_rules` (and summary evaluation state) over plain HTTP `/v2` while live sync is down. */
export class AlertRulesSnapshot extends Query.Service<AlertRulesSnapshot>()("maple/AlertRulesSnapshot", {
	args: SnapshotArgs,
	success: AlertRulesSnapshotData,
	error: LoadFailure,
	staleTime: "Infinity",
	tags: [AlertRulesSnapshotTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ orgId }: { readonly orgId: string }) =>
				listAllPages((query) => client.alertRules.list({ query })).pipe(
					Effect.map((items) => ({
						rules: Arr.map(items, (rule) => v2AlertRuleToRow(orgId, rule)),
						states: Arr.filter(
							Arr.map(items, (rule) => v2AlertRuleToStateRow(orgId, rule)),
							(state): state is NonNullable<typeof state> => state !== null,
						),
					})),
					Effect.timeout(FALLBACK_TIMEOUT),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** `alert_incidents` over plain HTTP `/v2` while live sync is down. */
export class AlertIncidentsSnapshot extends Query.Service<AlertIncidentsSnapshot>()(
	"maple/AlertIncidentsSnapshot",
	{
		args: SnapshotArgs,
		success: Schema.Array(AlertIncidentRowSchema),
		error: LoadFailure,
		staleTime: "Infinity",
		tags: [AlertIncidentsSnapshotTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ orgId }: { readonly orgId: string }) =>
				listAllPages((query) => client.alertIncidents.list({ query })).pipe(
					Effect.map((items) =>
						Arr.map(items, (incident) => v2AlertIncidentToRow(orgId, incident)),
					),
					Effect.timeout(FALLBACK_TIMEOUT),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}

/** `alert_destinations` over plain HTTP `/v2` while live sync is down. */
export class AlertDestinationsSnapshot extends Query.Service<AlertDestinationsSnapshot>()(
	"maple/AlertDestinationsSnapshot",
	{
		args: SnapshotArgs,
		success: Schema.Array(AlertDestinationRowSchema),
		error: LoadFailure,
		staleTime: "Infinity",
		tags: [AlertDestinationsSnapshotTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ orgId }: { readonly orgId: string }) =>
				listAllPages((query) => client.alertDestinations.list({ query })).pipe(
					Effect.map((items) =>
						Arr.map(items, (destination) => v2AlertDestinationToRow(orgId, destination)),
					),
					Effect.timeout(FALLBACK_TIMEOUT),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}
