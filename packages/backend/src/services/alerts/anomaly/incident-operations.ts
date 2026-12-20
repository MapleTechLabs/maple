import {
	AnomalyIncidentDocument,
	AnomalyIncidentFingerprint,
	AnomalyIncidentNotFoundError,
	AnomalyIncidentsListResponse,
	AnomalyIncidentTimeseriesResponse,
	AnomalyLinkedIssueNotFoundError,
	AnomalyTimeseriesBucket,
	type AnomalyIncidentId,
	type AnomalyIncidentSeverity,
	type AnomalyTimeseriesUnit,
	ErrorIssueId as ErrorIssueIdSchema,
	type OrgId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AnomalyDetectorStates,
	AnomalyIncidents,
	type AnomalyIncidentRow,
	ErrorIssues,
} from "@maple/db/tables"
import { CH, parseWarehouseDateTime, formatWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, Clock, DateTime, Effect, Option, Schema, Number as Num } from "effect"
import { timestampMs } from "@maple/backend/platform/time"
import type { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { isMissingRequestRollup } from "@maple/backend/services/warehouse/missing-table"
import { CURRENT_WINDOW_MINUTES, logWindowFromHours, type GoldenHour } from "./detection"
import { rollingCountBuckets } from "./rolling-counts"
import {
	seriesKey,
	decodeIncidentIdSync,
	type AnomalyDbExecute,
	parseRowFingerprints,
	isoFromEpoch,
	hourStartMs,
	HOUR_MS,
	SPIKE_WINDOW_MS,
	BASELINE_WINDOW_MS,
	TICK_CADENCE_MS,
} from "./incident-model"
import { sourced, type makeDetectorInputs } from "./detector-inputs"
import type { AnomalyDetectionServiceApi } from "../AnomalyDetectionService"

const decodeIssueIdSync = Schema.decodeUnknownSync(ErrorIssueIdSchema)

export const makeIncidentOperations = (
	dbExecute: AnomalyDbExecute,
	warehouse: WarehouseQueryService["Service"],
	fetchGoldenWindow: ReturnType<typeof makeDetectorInputs>["fetchGoldenWindow"],
) => {
	const incidentToDocument = (row: AnomalyIncidentRow): AnomalyIncidentDocument =>
		new AnomalyIncidentDocument({
			id: decodeIncidentIdSync(row.id),
			detectorKey: row.detectorKey,
			signalType: row.signalType,
			serviceName: row.serviceName,
			deploymentEnv: row.deploymentEnv,
			fingerprintHash: row.fingerprintHash ?? null,
			errorIssueId: row.errorIssueId ?? null,
			status: row.status,
			severity: row.severity,
			openedValue: row.openedValue,
			baselineMedian: row.baselineMedian,
			baselineSigma: row.baselineSigma,
			thresholdValue: row.thresholdValue,
			lastObservedValue: row.lastObservedValue,
			lastSampleCount: row.lastSampleCount,
			firstTriggeredAt: isoFromEpoch(row.firstTriggeredAt),
			lastTriggeredAt: isoFromEpoch(row.lastTriggeredAt),
			resolvedAt: row.resolvedAt === null ? null : isoFromEpoch(row.resolvedAt),
			resolveReason: row.resolveReason ?? null,
			triageStatus: row.triageStatus,
			fingerprints:
				row.fingerprintHash === null
					? []
					: Arr.map(
							parseRowFingerprints(row),
							(entry) =>
								new AnomalyIncidentFingerprint({
									fingerprintHash: entry.fingerprintHash,
									errorIssueId:
										entry.errorIssueId === null
											? null
											: decodeIssueIdSync(entry.errorIssueId),
									openedValue: entry.openedValue,
									lastValue: entry.lastValue,
									severity: entry.severity,
									attachedAt: isoFromEpoch(entry.attachedAt),
									resolvedAt:
										entry.resolvedAt === null ? null : isoFromEpoch(entry.resolvedAt),
								}),
						),
			reopenCount: row.reopenCount,
			lastReopenedAt: row.lastReopenedAt === null ? null : isoFromEpoch(row.lastReopenedAt),
		})

	const listIncidents: AnomalyDetectionServiceApi["listIncidents"] = Effect.fn(
		"AnomalyDetectionService.listIncidents",
	)(function* (orgId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select()
					.where(($) => [
						$.orgId.eq(orgId),
						opts.status ? $.status.eq(opts.status) : undefined,
						opts.signalType ? $.signalType.eq(opts.signalType) : undefined,
						opts.service ? $.serviceName.eq(opts.service) : undefined,
						opts.deploymentEnv ? $.deploymentEnv.eq(opts.deploymentEnv) : undefined,
						// Consolidated incidents carry secondary issue links inside
						// fingerprintsJson; the issue page should surface those too.
						opts.errorIssueId
							? PG.or(
									$.errorIssueId.eq(opts.errorIssueId),
									// jsonb has no LIKE operator; substring-match its text form.
									PG.sql
										.cond`${$.fingerprintsJson}::text LIKE ${`%"${opts.errorIssueId}"%`}`,
								)
							: undefined,
						opts.startTime ? $.lastTriggeredAt.gte(timestampMs(opts.startTime)) : undefined,
						opts.endTime ? $.firstTriggeredAt.lte(timestampMs(opts.endTime)) : undefined,
					])
					.orderBy(["lastTriggeredAt", "desc"], ["id", "desc"])
					.limit(opts.limit ?? 100)
					.offset(opts.offset ?? 0),
			),
		)
		return new AnomalyIncidentsListResponse({ incidents: Arr.map(rows, incidentToDocument) })
	})

	const countIncidentsByService: AnomalyDetectionServiceApi["countIncidentsByService"] = Effect.fn(
		"AnomalyDetectionService.countIncidentsByService",
	)(function* (orgId, opts) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const status = opts.status ?? "open"
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select(($) => ({
						serviceName: $.serviceName,
						deploymentEnv: $.deploymentEnv,
						signalType: $.signalType,
						// Severity is a two-value ladder, so counting the critical rows
						// says exactly what the caller needs without ordering strings.
						criticalCount: PG.countIf($.severity.eq("critical")),
						incidentCount: PG.count(),
						lastTriggeredAt: PG.max($.lastTriggeredAt),
					}))
					.where(($) => [$.orgId.eq(orgId), $.status.eq(status)])
					.groupBy("serviceName", "deploymentEnv", "signalType"),
			),
		)
		yield* Effect.annotateCurrentSpan({ "result.groupCount": rows.length })
		return Arr.map(rows, (row) => ({
			serviceName: row.serviceName,
			deploymentEnv: row.deploymentEnv,
			signalType: row.signalType,
			severity: (row.criticalCount > 0 ? "critical" : "warning") satisfies AnomalyIncidentSeverity,
			incidentCount: row.incidentCount,
			// A group has at least one row, so max() is never null here.
			lastTriggeredAt: isoFromEpoch(row.lastTriggeredAt ?? 0),
		}))
	})

	const requireIncidentRow = Effect.fn("AnomalyDetectionService.requireIncidentRow")(function* (
		orgId: OrgId,
		incidentId: AnomalyIncidentId,
	) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(AnomalyIncidents)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)])
					.limit(1),
			),
		)
		const row = rows[0]
		if (row === undefined) {
			return yield* new AnomalyIncidentNotFoundError({
				message: `No such anomaly incident: '${incidentId}'`,
				incidentId,
			})
		}
		return row
	})

	const getIncident: AnomalyDetectionServiceApi["getIncident"] = Effect.fn(
		"AnomalyDetectionService.getIncident",
	)(function* (orgId, incidentId) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.incident_id": incidentId })
		const row = yield* requireIncidentRow(orgId, incidentId)
		return incidentToDocument(row)
	})

	const resolveIncidentManually: AnomalyDetectionServiceApi["resolveIncidentManually"] = Effect.fn(
		"AnomalyDetectionService.resolveIncidentManually",
	)(function* (orgId, incidentId) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.incident_id": incidentId })
		const row = yield* requireIncidentRow(orgId, incidentId)
		if (row.status === "resolved") return incidentToDocument(row)
		const nowMs = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					const updated = yield* db.run(
						PG.update(AnomalyIncidents)
							.set({
								status: "resolved",
								resolveReason: "manual",
								resolvedAt: nowMs,
								updatedAt: nowMs,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(incidentId),
								// Guard against a concurrent tick resolving first.
								$.status.eq("open"),
							])
							.returning("id"),
					)
					if (updated.length === 0) return
					// Detector-state consistency: clear the open pointer and start the
					// cooldown atomically with the incident resolve so the next tick
					// doesn't immediately re-open the series or observe a split write.
					// Matched on openIncidentId (not detectorKey) so every series feeding
					// a consolidated incident is cleared, and a newer incident's state is
					// never clobbered.
					yield* db.run(
						PG.update(AnomalyDetectorStates)
							.set({
								openIncidentId: null,
								lastResolvedAt: nowMs,
								lastIncidentId: incidentId,
								consecutiveBreaches: 0,
								consecutiveHealthy: 0,
								updatedAt: nowMs,
							})
							.where(($) => [$.orgId.eq(orgId), $.openIncidentId.eq(incidentId)]),
					)
				}),
			),
		)
		const refreshed = yield* requireIncidentRow(orgId, incidentId)
		return incidentToDocument(refreshed)
	})

	const setIncidentIssue: AnomalyDetectionServiceApi["setIncidentIssue"] = Effect.fn(
		"AnomalyDetectionService.setIncidentIssue",
	)(function* (orgId, incidentId, issueId) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.anomaly.incident_id": incidentId,
			"maple.issue.id": issueId ?? "(none)",
		})
		const row = yield* requireIncidentRow(orgId, incidentId)
		if (issueId !== null) {
			const issueRows = yield* dbExecute((db) =>
				db.run(
					PG.from(ErrorIssues)
						.select("id")
						.where(($) => [$.orgId.eq(orgId), $.id.eq(issueId)])
						.limit(1),
				),
			)
			if (issueRows.length === 0) {
				return yield* new AnomalyLinkedIssueNotFoundError({
					message: `No such error issue: '${issueId}'`,
					issueId,
				})
			}
		}
		const nowMs = yield* Clock.currentTimeMillis
		yield* dbExecute((db) =>
			db.run(
				PG.update(AnomalyIncidents)
					.set({ errorIssueId: issueId, updatedAt: nowMs })
					.where(($) => [$.orgId.eq(orgId), $.id.eq(incidentId)]),
			),
		)
		const refreshed = yield* requireIncidentRow(orgId, incidentId)
		return {
			incident: incidentToDocument(refreshed),
			previousIssueId: row.errorIssueId ?? null,
		}
	})

	/** Max chart window; matches the detector's own baseline horizon. */
	const TIMESERIES_MAX_WINDOW_MS = BASELINE_WINDOW_MS

	const getIncidentTimeseries: AnomalyDetectionServiceApi["getIncidentTimeseries"] = Effect.fn(
		"AnomalyDetectionService.getIncidentTimeseries",
	)(function* (tenant, incidentId, opts) {
		const orgId = tenant.orgId
		yield* Effect.annotateCurrentSpan({ orgId, "maple.anomaly.incident_id": incidentId })
		const row = yield* requireIncidentRow(orgId, incidentId)
		const nowMs = yield* Clock.currentTimeMillis

		const defaultStart = Num.subtract(row.firstTriggeredAt, Num.multiply(24, HOUR_MS))
		const defaultEnd = Num.min(nowMs, Num.sum(row.resolvedAt ?? nowMs, Num.multiply(2, HOUR_MS)))
		const requestedStart =
			opts.startTime !== undefined ? parseWarehouseDateTime(opts.startTime) : defaultStart
		const requestedEnd = opts.endTime !== undefined ? parseWarehouseDateTime(opts.endTime) : defaultEnd
		const endMs = Num.min(Number.isFinite(requestedEnd) ? requestedEnd : defaultEnd, nowMs)
		const startUnclamped = Number.isFinite(requestedStart) ? requestedStart : defaultStart
		const startMs = Num.max(
			startUnclamped < endMs ? startUnclamped : defaultStart,
			Num.subtract(endMs, TIMESERIES_MAX_WINDOW_MS),
		)

		const currentHourStartMs = hourStartMs(nowMs)
		// The in-progress hour's point is the detector's own observation: the last 60 minutes.
		// It is drawn whenever the chart reaches now, even if that hour has no row yet.
		const isLiveBucket = (hourMs: number) => hourMs >= currentHourStartMs
		const reachesNow = endMs >= currentHourStartMs
		const sealedHours = <R extends { readonly hour: DateTime.Utc }>(rows: ReadonlyArray<R>) =>
			Arr.filter(rows, (r) => {
				const hourMs = DateTime.toEpochMillis(r.hour)
				return hourMs >= startMs && !isLiveBucket(hourMs)
			})

		const queryWindow = {
			orgId,
			startTime: formatWarehouseDateTime(startMs),
			endTime: formatWarehouseDateTime(endMs),
		}

		let unit: AnomalyTimeseriesUnit
		let bucketSeconds: number
		let buckets: AnomalyTimeseriesBucket[]

		if (row.signalType === "error_spike") {
			unit = "count_per_30m"
			bucketSeconds = Num.divideUnsafe(TICK_CADENCE_MS, 1000)
			// The incident threshold belongs to the primary fingerprint. Charting
			// all service errors against that one threshold is mathematically
			// invalid for consolidated incidents, so keep this series exact.
			const compiled = CH.compile(CH.anomalyErrorSpikeTimeseriesQuery(), {
				...queryWindow,
				// Include the preceding window so the first displayed point has
				// a complete rolling 30-minute value.
				startTime: DateTime.makeUnsafe(Num.subtract(startMs, SPIKE_WINDOW_MS)),
				fingerprintHash: row.fingerprintHash ?? "0",
				deploymentEnv: row.deploymentEnv,
				bucketSeconds,
			})
			const rows = yield* warehouse.compiledQuery(tenant, compiled, {
				profile: "list",
				context: "anomalyErrorSpikeTimeseries",
			})
			buckets = Arr.map(
				rollingCountBuckets(
					Arr.map(rows, (r) => ({
						bucketMs: DateTime.toEpochMillis(r.bucket),
						count: r.count,
					})),
					{
						startMs,
						endMs,
						stepMs: TICK_CADENCE_MS,
						windowMs: SPIKE_WINDOW_MS,
					},
				),
				(point) =>
					new AnomalyTimeseriesBucket({
						bucket: isoFromEpoch(point.bucketMs),
						value: point.count,
						sampleCount: point.count,
					}),
			)
		} else if (row.signalType === "log_volume") {
			unit = "per_minute"
			bucketSeconds = 3600
			const compiled = CH.compile(CH.anomalyLogVolumeTimeseriesQuery(), {
				...queryWindow,
				// From the hour before the first one drawn, so the in-progress point can blend in the previous hour.
				startTime: formatWarehouseDateTime(
					Num.subtract(hourStartMs(Num.min(startMs, currentHourStartMs)), HOUR_MS),
				),
				serviceName: row.serviceName,
				deploymentEnv: row.deploymentEnv,
			})
			const rows = yield* warehouse.compiledQuery(tenant, compiled, {
				profile: "list",
				context: "anomalyLogVolumeTimeseries",
			})
			const byHour = new Map(Arr.map(rows, (r) => [DateTime.toEpochMillis(r.hour), r]))
			const logBucket = (hourMs: number, errorLogCount: number) =>
				new AnomalyTimeseriesBucket({
					bucket: isoFromEpoch(hourMs),
					value: Num.divideUnsafe(errorLogCount, CURRENT_WINDOW_MINUTES),
					sampleCount: Num.round(errorLogCount, 0),
				})
			buckets = [
				...Arr.map(sealedHours(rows), (r) =>
					logBucket(DateTime.toEpochMillis(r.hour), r.errorLogCount),
				),
				...(reachesNow
					? [
							logBucket(
								currentHourStartMs,
								logWindowFromHours(
									byHour.get(Num.subtract(currentHourStartMs, HOUR_MS)),
									byHour.get(currentHourStartMs),
									nowMs,
								).errorLogCount,
							),
						]
					: []),
			]
		} else {
			bucketSeconds = 3600
			const seriesParams = {
				...queryWindow,
				serviceName: row.serviceName,
				deploymentEnv: row.deploymentEnv,
			}
			// The detector's own series: requests, or entry points on a cluster without the request rollup.
			const entryHistory = warehouse
				.compiledQuery(tenant, CH.compile(CH.anomalyEntrySignalTimeseriesQuery(), seriesParams), {
					profile: "list",
					context: "anomalyEntrySignalTimeseries",
				})
				.pipe(Effect.map(sourced("entry")))
			const history = yield* warehouse
				.compiledQuery(tenant, CH.compile(CH.anomalyTraceSignalTimeseriesQuery(), seriesParams), {
					profile: "list",
					context: "anomalyTraceSignalTimeseries",
				})
				.pipe(
					Effect.map(sourced("requests")),
					Effect.catchIf(isMissingRequestRollup, () => entryHistory),
				)
			const signalType = row.signalType
			unit =
				signalType === "error_rate"
					? "ratio"
					: signalType === "latency_p95"
						? "milliseconds"
						: "per_minute"
			const window = reachesNow
				? yield* Effect.asSome(fetchGoldenWindow(tenant, nowMs, currentHourStartMs, history.source))
				: Option.none()
			// The live point fell back to entry points: plot the history on that definition too.
			const rows = Option.exists(window, (w) => w.source !== history.source)
				? (yield* entryHistory).rows
				: history.rows
			// No minutely row means no traffic in the window: zero, as the detector sees it.
			const live = Option.getOrUndefined(
				Option.map(
					window,
					(w): GoldenHour =>
						w.rows.get(seriesKey(row)) ?? { requestCount: 0, errorCount: 0, p95Ms: 0 },
				),
			)
			const points: ReadonlyArray<readonly [number, GoldenHour]> = [
				...Arr.map(sealedHours(rows), (r): readonly [number, GoldenHour] => [
					DateTime.toEpochMillis(r.hour),
					r,
				]),
				...(live === undefined ? [] : [[currentHourStartMs, live] as const]),
			]
			buckets = Arr.map(points, ([hourMs, observed]) => {
				const { requestCount, errorCount, p95Ms } = observed
				const value =
					signalType === "error_rate"
						? requestCount > 0
							? Num.divideUnsafe(errorCount, requestCount)
							: 0
						: signalType === "latency_p95"
							? p95Ms
							: Num.divideUnsafe(requestCount, CURRENT_WINDOW_MINUTES)
				return new AnomalyTimeseriesBucket({
					bucket: isoFromEpoch(hourMs),
					value,
					sampleCount: Num.round(requestCount, 0),
				})
			})
		}

		return new AnomalyIncidentTimeseriesResponse({
			signalType: row.signalType,
			unit,
			bucketSeconds,
			buckets,
			baselineMedian: row.baselineMedian,
			thresholdValue: row.thresholdValue,
		})
	})

	return {
		listIncidents,
		countIncidentsByService,
		getIncident,
		resolveIncidentManually,
		setIncidentIssue,
		getIncidentTimeseries,
	}
}
