import { AnomalyIncidentDocument, AnomalyPersistenceError } from "@maple/domain/http"
import type { AnomalyIncidentRow } from "@maple/db/tables"
import { Schema } from "effect"
import { type makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { parseFingerprints, type IncidentFingerprintEntry } from "./consolidation"

export const seriesKey = (row: { readonly serviceName: string; readonly deploymentEnv: string }) =>
	`${row.serviceName}\u0000${row.deploymentEnv}`

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
export const decodeIncidentIdSync = Schema.decodeUnknownSync(AnomalyIncidentDocument.fields.id)
const decodeIsoSync = Schema.decodeUnknownSync(AnomalyIncidentDocument.fields.firstTriggeredAt)
export const HOUR_MS = 60 * 60 * 1000
export const BASELINE_WINDOW_MS = 7 * 24 * HOUR_MS
export const SPIKE_WINDOW_MS = 30 * 60 * 1000
export const TICK_CADENCE_MS = 5 * 60 * 1000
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

export const isoFromEpoch = (ms: number) => decodeIsoSync(new Date(ms).toISOString())

export type AnomalyDbExecute = ReturnType<typeof makeDbExecute<AnomalyPersistenceError>>
