import type { MapleDb } from "@maple/db/client"
import type { ErrorIssueEventInsert, ErrorNotificationPolicyRow } from "@maple/db/tables"
import type {
	ActorId,
	AlertDestinationId,
	ErrorIncidentId,
	ErrorIncidentReason,
	ErrorIssueEventId,
	ErrorIssueId,
	ErrorNotificationEnvironmentRoute,
	IssueSeverity,
	OrgId,
} from "@maple/domain/http"
import type { ErrorEnvironmentObservation, ErrorNotificationScope } from "./error-notification-routing"
import { Array as Arr, Effect } from "effect"

export interface ErrorTickScanRow {
	readonly fingerprintHash: string
	/** The hashes the previous fingerprint version gave this error, while a bump settles. */
	readonly previousFingerprintHashes?: ReadonlyArray<string> | undefined
	/** Other hashes sharing this one's grouping key (`grouping-keys.ts`): one issue's. */
	readonly groupedFingerprintHashes?: ReadonlyArray<string> | undefined
	readonly serviceName: string
	readonly exceptionType: string
	readonly exceptionMessage: string
	readonly errorLabel: string
	readonly topFrame: string
	/** Every distinct build the fingerprint was seen from in this window. */
	readonly serviceVersions: ReadonlyArray<string>
	/** Per-environment occurrence breakdown in this tick, populated when notifications may fire. */
	readonly environmentObservations?: ReadonlyArray<ErrorEnvironmentObservation> | undefined
	readonly count: number
	readonly firstSeenMs: number
	readonly lastSeenMs: number
}

export interface PendingErrorTriage {
	readonly issueId: ErrorIssueId
	readonly incidentId: ErrorIncidentId
	readonly reason: ErrorIncidentReason
	readonly severity: IssueSeverity | null
	readonly row: ErrorTickScanRow
}

export interface PersistErrorTickWindowInput {
	readonly orgId: OrgId
	readonly actorId: ActorId
	readonly rows: ReadonlyArray<ErrorTickScanRow>
	readonly policy: ErrorNotificationPolicyRow
	readonly destinationIds: ReadonlyArray<AlertDestinationId>
	readonly environmentRoutes?: ReadonlyArray<ErrorNotificationEnvironmentRoute> | undefined
	readonly notificationScope?: ErrorNotificationScope | undefined
	readonly windowEndMs: number
	readonly autoResolveMinutes: number
	readonly claimToken: string
	/** See `EarlyPromotionsPerDay`. */
	readonly earlyPromotionsPerDay: number
	/** Open no issue for an error only Maple's own previews saw (`seenOnlyInPreviews`). */
	readonly holdPreviewErrors: boolean
	/** The org's grouping rules the rows' grouping siblings were computed under. */
	readonly groupingDigest: string
	readonly makeIssueId: () => ErrorIssueId
	readonly makeIncidentId: () => ErrorIncidentId
	readonly makeEventId: () => ErrorIssueEventId
}

export interface PersistErrorTickWindowResult {
	readonly issuesTouched: number
	readonly incidentsOpened: number
	readonly incidentsResolved: number
	readonly pendingTriages: ReadonlyArray<PendingErrorTriage>
}

/** The handle `persistErrorTickWindow` runs its statements on, inside its transaction. */
export type ErrorTickTransaction = MapleDb

/**
 * Rows per statement for the window's bulk reads and writes. Postgres caps a
 * statement at 32,767 bind parameters and the widest write here binds 26 per
 * row, so a single statement per window stops committing past ~1,200
 * fingerprints. A steady-state window is far below this and still runs every
 * write as one statement.
 */
export const BULK_CHUNK_ROWS = 500

/** How long a delivered, failed or silenced notification outbox row is kept for debugging. */
export const NOTIFICATION_DELIVERY_RETENTION_DAYS = 30

export const chunks = <A>(items: ReadonlyArray<A>) => Arr.chunksOf(items, BULK_CHUNK_ROWS)

export const inChunks = <A, B, E>(
	items: ReadonlyArray<A>,
	run: (chunk: Array<A>) => Effect.Effect<ReadonlyArray<B>, E>,
): Effect.Effect<Array<B>, E> =>
	Effect.forEach(chunks(items), run).pipe(Effect.map((results) => results.flat()))

export const buildEvent = (
	input: PersistErrorTickWindowInput,
	issueId: ErrorIssueId,
	type: ErrorIssueEventInsert["type"],
	options: {
		readonly fromState?: ErrorIssueEventInsert["fromState"]
		readonly toState?: ErrorIssueEventInsert["toState"]
		readonly payload?: Record<string, unknown>
	} = {},
): ErrorIssueEventInsert => ({
	id: input.makeEventId(),
	orgId: input.orgId,
	issueId,
	actorId: input.actorId,
	type,
	fromState: options.fromState ?? null,
	toState: options.toState ?? null,
	payloadJson: options.payload ?? {},
	createdAt: input.windowEndMs,
})
