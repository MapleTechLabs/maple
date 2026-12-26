import { AnomalyIncidentDocument, AnomalyPersistenceError } from "@maple/domain/http"
import type { AnomalyIncidentRow } from "@maple/db/tables"
import { DateTime, Duration, Schema } from "effect"
import { type makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { parseFingerprints, type IncidentFingerprintEntry } from "./consolidation"

export const seriesKey = (row: { readonly serviceName: string; readonly deploymentEnv: string }) =>
	`${row.serviceName}\u0000${row.deploymentEnv}`

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
export const decodeIncidentIdSync = Schema.decodeUnknownSync(AnomalyIncidentDocument.fields.id)
const decodeIsoSync = Schema.decodeUnknownSync(AnomalyIncidentDocument.fields.firstTriggeredAt)
export const HOUR_MS = Duration.toMillis(Duration.hours(1))
export const hourStartMs = (ms: number) =>
	DateTime.toEpochMillis(DateTime.startOf(DateTime.makeUnsafe(ms), "hour"))
export const BASELINE_WINDOW_MS = Duration.toMillis(Duration.days(7))
export const SPIKE_WINDOW_MS = Duration.toMillis(Duration.minutes(30))
/** A series unseen this long has no data: its open incident resolves and its breach run starts over. */
export const NO_DATA_RESOLVE_MS = HOUR_MS
export const TICK_CADENCE_MS = Duration.toMillis(Duration.minutes(5))
export const makePersistenceError = makePersistenceErrorMapper(
	AnomalyPersistenceError,
	"Anomaly persistence failure",
)

/**
 * Adapt an incident row (jsonb -> unknown[]) to the JSON-string shape the pure
 * consolidation helpers operate on.
 */
export const parseRowFingerprints = (row: AnomalyIncidentRow): IncidentFingerprintEntry[] =>
	parseFingerprints({
		detectorKey: row.detectorKey,
		fingerprintHash: row.fingerprintHash,
		errorIssueId: row.errorIssueId,
		severity: row.severity,
		openedValue: row.openedValue,
		lastObservedValue: row.lastObservedValue,
		firstTriggeredAt: row.firstTriggeredAt,
		fingerprintsJson: encodeJson(row.fingerprintsJson),
	})

export const isoFromEpoch = (ms: number) => decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

export type AnomalyDbExecute = ReturnType<typeof makeDbExecute<AnomalyPersistenceError>>
