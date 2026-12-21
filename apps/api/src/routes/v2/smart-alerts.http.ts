import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import { isoTimestamp, MapleApiV2, paginateOffsetQuery, V2ParameterInvalid } from "@maple/domain/http/v2"
import type {
	V2SmartAlertsSettings,
	V2SmartAlertsShadow,
	V2SmartAlertsShadowDecision,
	V2SmartAlertsShadowStatus,
} from "@maple/domain/http/v2"
import { SMART_ALERTS_SHADOW_WARMUP_MINUTES } from "@maple/domain/smart-alerts-shadow"
import { Array as Arr, Clock, Duration, Effect, Number as Num, Option } from "effect"
import { timestampMs } from "@maple/backend-platform/time"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import {
	SmartAlertsShadowService,
	type SmartAlertsSettingsSnapshot,
	type SmartAlertsShadowDecision,
	type SmartAlertsShadowStateSnapshot,
	type SmartAlertsShadowStatus,
} from "@maple/backend-alerting/SmartAlertsShadowService"

/** The worker reports every minute; this long without one means it stopped. */
export const SMART_ALERTS_SHADOW_STALLED_AFTER_MS = Duration.toMillis(Duration.minutes(10))

const statusOf = (state: SmartAlertsShadowStateSnapshot | null, nowMs: number): V2SmartAlertsShadowStatus =>
	state === null
		? "waiting"
		: Num.subtract(nowMs, state.reportedAtMs) > SMART_ALERTS_SHADOW_STALLED_AFTER_MS
			? "stalled"
			: state.warmupMinutes < SMART_ALERTS_SHADOW_WARMUP_MINUTES
				? "warming_up"
				: "scoring"

export const toV2SmartAlertsShadow = (
	{ state, counts }: SmartAlertsShadowStatus,
	nowMs: number,
): V2SmartAlertsShadow => ({
	object: "smart_alerts_shadow",
	status: statusOf(state, nowMs),
	processed_through: state === null ? null : isoTimestamp(state.processedThroughMs),
	warmup_minutes: state?.warmupMinutes ?? 0,
	warmup_required_minutes: SMART_ALERTS_SHADOW_WARMUP_MINUTES,
	version: state?.version ?? null,
	reported_at: state === null ? null : isoTimestamp(state.reportedAtMs),
	decision_counts: counts,
})

const toV2Evidence = ({
	windowMinutes,
	sampleCount,
	...fields
}: NonNullable<SmartAlertsShadowDecision["evidence"]>) => ({
	...fields,
	...Option.match(Option.fromUndefinedOr(windowMinutes), {
		onNone: () => undefined,
		onSome: (value) => ({ window_minutes: value }),
	}),
	...Option.match(Option.fromUndefinedOr(sampleCount), {
		onNone: () => undefined,
		onSome: (value) => ({ sample_count: value }),
	}),
})

const toV2Decision = (decision: SmartAlertsShadowDecision): V2SmartAlertsShadowDecision => ({
	object: "smart_alerts_shadow.decision",
	minute: isoTimestamp(decision.minuteMs),
	decision: decision.decision,
	service_name: decision.service,
	reason: decision.reason,
	version: decision.version,
	...Option.match(Option.fromNullishOr(decision.evidence), {
		onNone: () => undefined,
		onSome: (value) => ({ evidence: toV2Evidence(value) }),
	}),
	recorded_at: isoTimestamp(decision.recordedAtMs),
	notified_at: decision.notifiedAtMs === null ? null : isoTimestamp(decision.notifiedAtMs),
})

const toV2Settings = (settings: SmartAlertsSettingsSnapshot): V2SmartAlertsSettings => ({
	object: "smart_alerts_settings",
	page_destination_ids: settings.pageDestinationIds,
	warning_destination_ids: settings.warningDestinationIds,
	updated_at: settings.updatedAtMs === null ? null : isoTimestamp(settings.updatedAtMs),
})

export const HttpV2SmartAlertsLive = HttpApiBuilder.group(MapleApiV2, "smartAlerts", (handlers) =>
	Effect.gen(function* () {
		const shadow = yield* SmartAlertsShadowService

		return handlers
			.handle("getShadow", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const status = yield* shadow.status(tenant.orgId)
					const now = yield* Clock.currentTimeMillis
					return toV2SmartAlertsShadow(status, now)
				}),
			)
			.handle("listShadowDecisions", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const sinceMs = Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(query.since), timestampMs),
					)
					const untilMs = Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(query.until), timestampMs),
					)
					const page = yield* paginateOffsetQuery(query, (window) =>
						shadow
							.listDecisions(tenant.orgId, {
								...window,
								decision: query.decision,
								service: query.service,
								sinceMs,
								untilMs,
							})
							.pipe(Effect.map((rows) => Arr.map(rows, toV2Decision))),
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("getSettings", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					return yield* Effect.map(shadow.settings(tenant.orgId), toV2Settings)
				}),
			)
			.handle("updateSettings", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const saved = yield* shadow
						.saveSettings(tenant.orgId, tenant.userId, {
							pageDestinationIds: payload.page_destination_ids,
							warningDestinationIds: payload.warning_destination_ids,
						})
						.pipe(
							Effect.catchTag(
								"@maple/backend/services/alerts/SmartAlertsUnknownDestinationError",
								(error) =>
									Effect.fail(
										V2ParameterInvalid.make(
											"A destination id is not one of this organization's destinations.",
											{
												param: Arr.some(payload.page_destination_ids, (id) =>
													Arr.contains(error.destinationIds, id),
												)
													? "page_destination_ids"
													: "warning_destination_ids",
											},
										),
									),
							),
						)
					yield* recordHttpAudit("smart_alerts_settings.updated", {
						metadata: {
							page_destinations: saved.pageDestinationIds.length,
							warning_destinations: saved.warningDestinationIds.length,
						},
					})
					return toV2Settings(saved)
				}),
			)
	}),
)
