import { HttpApiBuilder } from "effect/http-api"
import { CurrentTenant } from "@maple/domain/http"
import {
	isoTimestamp,
	MapleApiV2,
	paginateArray,
	sloSliFromWire,
	sloSliToWire,
	V2InsufficientPermissions,
} from "@maple/domain/http/v2"
import type { V2Slo, V2SloAlertingParams, V2SloStatus } from "@maple/domain/http/v2"
import { Effect, Array as Arr, Option } from "effect"
import { auditDiff } from "@/routes/v2/audit-changes"
import { toCamelKeys } from "@/routes/v2/wire-keys"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import * as Policy from "@maple/domain/policy"
import { type SloRecord, type SloStatus, SlosService } from "@maple/backend-alerting/slos/SlosService"

// An SLO owns a burn-rate alert rule, so writes need the same permission as alert rules.

export const toV2Slo = (slo: SloRecord): V2Slo => ({
	id: slo.id,
	object: "slo",
	name: slo.name,
	description: slo.description,
	service_name: slo.serviceName,
	environments: slo.environments,
	sli: sloSliToWire(slo.sli),
	target_percent: slo.targetPercent,
	window_days: slo.windowDays,
	alert_rule_id: slo.alertRuleId,
	alerting: {
		enabled: slo.alerting.enabled,
		critical_destination_ids: slo.alerting.criticalDestinationIds,
		warning_destination_ids: slo.alerting.warningDestinationIds,
	},
	created_at: isoTimestamp(slo.createdAt),
	updated_at: isoTimestamp(slo.updatedAt),
})

const toV2Status = (sloId: SloRecord["id"], status: SloStatus): V2SloStatus => ({
	object: "slo.status",
	slo_id: sloId,
	as_of: isoTimestamp(status.asOfMs),
	total_events: status.total,
	good_events: status.good,
	sample_count: status.samples,
	sli: status.sli,
	budget_remaining: status.budgetRemaining,
	burn_windows: Arr.map(status.burnWindows, (window) => ({
		window_minutes: window.windowMinutes,
		burn_rate: window.burnRate,
		total_events: window.total,
		good_events: window.good,
		sample_count: window.samples ?? window.total,
	})),
})

const sloAuditDiff = auditDiff({
	fields: [
		"name",
		"description",
		"service_name",
		"environments",
		"sli",
		"target_percent",
		"window_days",
		"alerting",
	],
})

/** Wire alerting params to the service's, keeping only the fields the caller sent. */
const alertingFromWire = (alerting: V2SloAlertingParams | undefined) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(alerting), (alerting) => ({ alerting: toCamelKeys(alerting) })),
	)

const requireManage = Effect.gen(function* () {
	const tenant = yield* CurrentTenant.Context
	yield* Policy.check(tenant.permissions, "slos:manage", (denial) =>
		V2InsufficientPermissions.make(denial.message),
	)
	return tenant
})

export const HttpV2SlosLive = HttpApiBuilder.group(MapleApiV2, "slos", (handlers) =>
	Effect.gen(function* () {
		const service = yield* SlosService

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const slos = yield* service.list(tenant.orgId)
					const page = yield* paginateArray(Arr.map(slos, toV2Slo), query)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const slo = yield* service.get(tenant.orgId, params.id)
					return toV2Slo(slo)
				}),
			)
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* requireManage
					const { sli, alerting, ...rest } = payload
					const created = yield* service.create(tenant.orgId, {
						...toCamelKeys(rest),
						sli: sloSliFromWire(sli),
						...alertingFromWire(alerting),
						createdBy: tenant.userId,
					})
					yield* recordHttpAudit("slo.created", {
						resourceId: created.id,
						metadata: { name: created.name, service: created.serviceName },
					})
					return toV2Slo(created)
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* requireManage
					const current = yield* service.get(tenant.orgId, params.id)
					const { sli, alerting, ...rest } = payload
					const updated = yield* service.update(tenant.orgId, params.id, {
						...toCamelKeys(rest),
						...Option.match(Option.fromUndefinedOr(sli), {
							onNone: () => undefined,
							onSome: (sli) => ({ sli: sloSliFromWire(sli) }),
						}),
						...alertingFromWire(alerting),
						updatedBy: tenant.userId,
					})
					yield* recordHttpAudit("slo.updated", {
						resourceId: updated.id,
						changes: sloAuditDiff(payload, toV2Slo(current), toV2Slo(updated)),
						metadata: { name: updated.name },
					})
					return toV2Slo(updated)
				}),
			)
			.handle("status", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const status = yield* service.status(tenant, params.id)
					return toV2Status(params.id, status)
				}),
			)
			.handle("statuses", () =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const rows = yield* service.statuses(tenant)
					return {
						object: "slo.status_list" as const,
						data: Arr.map(rows, (row) => toV2Status(row.slo.id, row.status)),
					}
				}),
			)
			.handle("history", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const history = yield* service.history(tenant, params.id)
					return {
						object: "slo.history" as const,
						slo_id: params.id,
						as_of: isoTimestamp(history.asOfMs),
						bucket_seconds: history.bucketSeconds,
						points: Arr.map(history.points, (point) => ({
							at: isoTimestamp(point.atMs),
							sli: point.sli,
							budget_remaining: point.budgetRemaining,
							burn_rate: point.burnRate,
						})),
					}
				}),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* requireManage
					const deleted = yield* service.delete(tenant.orgId, params.id)
					yield* recordHttpAudit("slo.deleted", { resourceId: deleted })
					return { id: deleted, object: "slo" as const, deleted: true as const }
				}),
			)
	}),
)
