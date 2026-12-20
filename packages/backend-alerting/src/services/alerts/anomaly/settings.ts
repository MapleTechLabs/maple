import {
	AnomalyDetectorSettingsDocument,
	AnomalyPersistenceError,
	AnomalySignalType,
	type OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AnomalyDetectorSettings, type AnomalyDetectorSettingsRow } from "@maple/db/tables"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { type AnomalyDbExecute, isoFromEpoch } from "./incident-model"
import type { AnomalyDetectionServiceApi } from "../AnomalyDetectionService"

const decodeMutedSignalResult = Schema.decodeUnknownResult(AnomalySignalType)

/** The settings columns an update writes: only the fields the request supplied, plus the audit pair. */
interface AnomalySettingsPatch {
	enabled?: AnomalyDetectorSettingsRow["enabled"]
	sensitivity?: AnomalyDetectorSettingsRow["sensitivity"]
	mutedSignalsJson?: AnomalyDetectorSettingsRow["mutedSignalsJson"]
	includedEnvironmentsJson?: AnomalyDetectorSettingsRow["includedEnvironmentsJson"]
	readonly updatedAt: number
	readonly updatedBy: AnomalyDetectorSettingsRow["updatedBy"]
}

export const parseMutedSignals = (raw: ReadonlyArray<string>): ReadonlyArray<AnomalySignalType> =>
	Arr.filterMap(raw, (value) => decodeMutedSignalResult(value))

export const makeAnomalySettings = (dbExecute: AnomalyDbExecute) => {
	const settingsToDocument = (row: AnomalyDetectorSettingsRow): AnomalyDetectorSettingsDocument =>
		new AnomalyDetectorSettingsDocument({
			enabled: row.enabled,
			sensitivity: row.sensitivity,
			mutedSignals: parseMutedSignals(row.mutedSignalsJson),
			includedEnvironments: row.includedEnvironmentsJson,
			updatedAt: isoFromEpoch(row.updatedAt),
			updatedBy: row.updatedBy ?? null,
		})

	const loadSettingsRow = Effect.fn("AnomalyDetectionService.loadSettingsRow")(function* (orgId: OrgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyDetectorSettings)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		return rows[0]
	})

	const ensureSettingsRow = Effect.fn("AnomalyDetectionService.ensureSettingsRow")(function* (
		orgId: OrgId,
		nowMs: number,
	) {
		const existing = yield* loadSettingsRow(orgId)
		if (existing != null) return existing
		yield* dbExecute((db) =>
			db.run(
				PG.insertInto(AnomalyDetectorSettings)
					.values({
						orgId,
						enabled: true,
						sensitivity: "normal",
						mutedSignalsJson: [],
						includedEnvironmentsJson: [],
						createdAt: nowMs,
						updatedAt: nowMs,
					})
					.onConflictDoNothing(),
			),
		)
		const refreshed = yield* loadSettingsRow(orgId)
		if (refreshed == null) {
			return yield* new AnomalyPersistenceError({ message: "Failed to create anomaly settings row" })
		}
		return refreshed
	})

	const getSettings: AnomalyDetectionServiceApi["getSettings"] = Effect.fn(
		"AnomalyDetectionService.getSettings",
	)(function* (orgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const nowMs = yield* Clock.currentTimeMillis
		const row = yield* ensureSettingsRow(orgId, nowMs)
		return settingsToDocument(row)
	})

	const updateSettings: AnomalyDetectionServiceApi["updateSettings"] = Effect.fn(
		"AnomalyDetectionService.updateSettings",
	)(function* (orgId, userId, request) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const nowMs = yield* Clock.currentTimeMillis
		const existing = yield* ensureSettingsRow(orgId, nowMs)
		// Only the supplied fields: writing back the rest of an earlier read would undo a concurrent PATCH.
		const next: AnomalySettingsPatch = {
			updatedAt: nowMs,
			updatedBy: userId,
		}
		if (request.enabled !== undefined) next.enabled = request.enabled
		if (request.sensitivity !== undefined) next.sensitivity = request.sensitivity
		if (request.mutedSignals !== undefined) next.mutedSignalsJson = request.mutedSignals
		if (request.includedEnvironments !== undefined)
			next.includedEnvironmentsJson = Arr.dedupe(request.includedEnvironments)
		yield* dbExecute((db) =>
			db.run(
				PG.update(AnomalyDetectorSettings)
					.set(next)
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)
		const refreshed = yield* loadSettingsRow(orgId)
		return settingsToDocument(refreshed ?? { ...existing, ...next })
	})

	return { ensureSettingsRow, getSettings, updateSettings }
}
