import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import { isoTimestamp, MapleApiV2, paginateOffsetQuery } from "@maple/domain/http/v2"
import type {
	V2SmartAlertsShadow,
	V2SmartAlertsShadowDecision,
	V2SmartAlertsShadowStatus,
} from "@maple/domain/http/v2"
import { SMART_ALERTS_SHADOW_WARMUP_MINUTES } from "@maple/domain/smart-alerts-shadow"
import { Array as Arr, Clock, Duration, Effect, Number as Num } from "effect"
import {
	SmartAlertsShadowService,
	type SmartAlertsShadowDecision,
	type SmartAlertsShadowStateSnapshot,
	type SmartAlertsShadowStatus,
} from "@maple/backend/services/alerts/SmartAlertsShadowService"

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

const toV2Decision = (decision: SmartAlertsShadowDecision): V2SmartAlertsShadowDecision => ({
	object: "smart_alerts_shadow.decision",
	minute: isoTimestamp(decision.minuteMs),
	decision: decision.decision,
	service_name: decision.service,
	reason: decision.reason,
	recorded_at: isoTimestamp(decision.recordedAtMs),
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
					const page = yield* paginateOffsetQuery(query, (window) =>
						shadow
							.listDecisions(tenant.orgId, { ...window, decision: query.decision })
							.pipe(Effect.map((rows) => Arr.map(rows, toV2Decision))),
					)
					return { object: "list" as const, ...page }
				}),
			)
	}),
)
