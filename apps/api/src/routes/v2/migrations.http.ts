import { HttpApiBuilder } from "effect/http-api"
import { AlertForbiddenError, AlertRuleNotFoundError, CurrentTenant } from "@maple/domain/http"
import { isoTimestamp, MapleApiV2, paginateOffsetQuery } from "@maple/domain/http/v2"
import { MigrationRateLimitedError, MigrationUnavailableError } from "@maple/domain/migration/model"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Struct } from "effect"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { CliDeviceAuthService, MIGRATION_DEVICE_NAME } from "@maple/backend-core/auth/CliDeviceAuthService"
import { MigrationService } from "@maple/backend-core/migration/MigrationService"
import { requireMigrations } from "@maple/backend-core/migration/require-migrations"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { updateRuleWithAudit } from "./alert-rules.http"
import { requirePerson } from "./require-person"

export const HttpV2MigrationsLive = HttpApiBuilder.group(MapleApiV2, "migrations", (handlers) =>
	Effect.gen(function* () {
		const migrations = yield* MigrationService
		const featureFlags = yield* OrganizationFeatureFlagsService
		const cliAuth = yield* CliDeviceAuthService
		const auth = yield* AuthService
		const alerts = yield* AlertsService
		const alertRules = yield* AlertRulesService

		/** The caller's tenant, once its org is in the `migrations` rollout. */
		const enabledTenant = Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			yield* requireMigrations(featureFlags, tenant.orgId)
			return tenant
		})

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					const page = yield* paginateOffsetQuery(query, (window) =>
						migrations.list(tenant.orgId, window),
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("current", () =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					const actor = yield* CurrentAuditActor
					const migration = yield* migrations.current(tenant.orgId, actor?.apiKeyId)
					return { object: "migration_lookup" as const, migration }
				}),
			)
			.handle("start", () =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					// The code signs an agent in as the caller, so only the caller's own session may mint it.
					yield* requirePerson
					const userEmail = yield* auth.getUserEmail(tenant.userId)
					const code = yield* cliAuth
						.createHandoff(
							{
								orgId: tenant.orgId,
								userId: tenant.userId,
								roles: tenant.roles,
								permissions: tenant.permissions,
								userEmail,
							},
							"migration",
						)
						.pipe(
							Effect.catchTags({
								"@maple/http/errors/CliDeviceRateLimitError": (error) =>
									Effect.fail(new MigrationRateLimitedError({ message: error.message })),
								"@maple/http/errors/CliDevicePersistenceError": (error) =>
									Effect.fail(
										new MigrationUnavailableError({
											message: error.message,
											operation: "code",
											cause: null,
										}),
									),
							}),
						)
					const { migration, isNew } = yield* migrations.start(
						{ orgId: tenant.orgId, userId: tenant.userId },
						code,
					)
					yield* recordHttpAudit("cli_session.approved", {
						metadata: { deviceName: MIGRATION_DEVICE_NAME, roles: [...tenant.roles] },
					})
					if (isNew) yield* recordHttpAudit("migration.started", { resourceId: migration.id })
					return {
						object: "migration_prompt" as const,
						code: code.code,
						expires_at: isoTimestamp(code.expiresAt),
						migration,
					}
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					return yield* migrations.get(tenant.orgId, params.id)
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					// What a person decides on the page. The agent has its own tools and never needs these.
					yield* requirePerson
					const migration = yield* migrations.update(tenant.orgId, params.id, payload)
					yield* recordHttpAudit(
						payload.end === "finish"
							? "migration.finished"
							: payload.end === "stop"
								? "migration.stopped"
								: "migration.updated",
						{
							resourceId: params.id,
							metadata: { fields: Arr.join(Struct.keys(payload), ",") },
						},
					)
					return migration
				}),
			)
			.handle("enableAlerts", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					// The agent holds a key and is told to leave this to the person.
					yield* requirePerson
					// Leaving all of them off is a decision about alerts too.
					yield* Policy.check(
						tenant.permissions,
						"alerts:manage",
						(denial) => new AlertForbiddenError({ message: denial.message }),
					)
					const ready = yield* migrations.alertsToTurnOn(tenant.orgId, params.id, payload.item_ids)
					const { rules } = yield* alertRules.listRules(tenant.orgId)
					// Several old alerts may have become one rule.
					const ruleIds = Arr.dedupe(Arr.map(ready, (alert) => alert.ruleId))
					const [turnedOn, failed] = yield* Effect.forEach(ruleIds, (ruleId) =>
						Option.match(
							Arr.findFirst(rules, (rule) => rule.id === ruleId),
							{
								onNone: () =>
									Effect.fail(
										new AlertRuleNotFoundError({
											message: "No such alert rule.",
											ruleId,
										}),
									),
								onSome: (rule) => updateRuleWithAudit(alerts, rule, { enabled: true }),
							},
						).pipe(Effect.result),
					).pipe(Effect.map(Arr.separate))
					const [failure] = failed
					// The others stay in `alerts_to_turn_on`, and trying again says why.
					if (failure !== undefined && turnedOn.length === 0) return yield* failure
					yield* Effect.annotateCurrentSpan({
						"maple.migration.alerts_turned_on": turnedOn.length,
						"maple.migration.alerts_failed": failed.length,
					})
					if (failure !== undefined) {
						yield* Effect.logWarning("Some alerts of a migration were not turned on", failure)
					}
					const migration = yield* migrations.alertsTurnedOn(tenant.orgId, params.id, {
						names: Arr.map(turnedOn, (rule) => rule.name),
						isDecided: failure === undefined,
					})
					yield* recordHttpAudit("migration.updated", {
						resourceId: params.id,
						metadata: { fields: "alerts" },
					})
					return migration
				}),
			)
			.handle("listItems", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					const page = yield* paginateOffsetQuery(query, (window) =>
						migrations.listItems(tenant.orgId, params.id, query, window),
					)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("listDays", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* enabledTenant
					const data = yield* migrations.listDays(tenant.orgId, params.id, query)
					return { object: "list" as const, data, has_more: false, next_cursor: null }
				}),
			)
	}),
)
