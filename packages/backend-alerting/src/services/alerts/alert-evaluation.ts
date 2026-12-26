import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertIncidents, AlertRuleStates } from "@maple/db/tables"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { Array as Arr, Context, Effect, Option, Result } from "effect"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import { CostBudgetSource } from "./cost-budget-port"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { SloAlertSource } from "@maple/backend-alerting/slos/SloAlertSource"
import { UptimeAlertSource } from "@maple/backend-alerting/uptime/UptimeAlertSource"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { makeAlertEvaluationProcessor } from "./alert-evaluation-processor"
import { makeAlertRuleEvaluator } from "./alert-rule-evaluator"
import { makeAlertRuleOperations } from "./alert-rule-operations"
import { makeAlertScheduler } from "./alert-scheduler"
import { makeAlertSchedulerPrefetch } from "./alert-scheduler-prefetch"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AlertRulePersistenceApi, AlertIncidentResolution } from "./alert-incident-resolution"
import type { AlertRuleClaimsApi } from "./alert-rule-claims"
import type { AlertDestinationDeliveryApi } from "@maple/backend-notifications/AlertDestinationDelivery"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { MobilePushServiceApi } from "@maple/backend-notifications/push/MobilePushService"

const make = Effect.gen(function* () {
	const queryEngine = yield* QueryEngineService
	const uptimeAlerts = yield* UptimeAlertSource
	const sloAlerts = yield* SloAlertSource
	const auditTrail = yield* AuditTrailService
	const costBudgetsOption = yield* Effect.serviceOption(CostBudgetSource)
	const costBudgets = Option.getOrElse(costBudgetsOption, () => ({
		progress: () => Effect.succeed([]),
	}))
	const orgChSettings = yield* OrgClickHouseRuntimeConfig
	// Starts the investigation for issues created from freshly opened incidents.
	const starter = yield* InvestigationStarter

	/** Ad-hoc previews and scheduled ticks must evaluate rules against the same sources. */
	return (options: {
		readonly database: DatabaseApi
		readonly runtime: AlertRuntimeApi
		readonly warehouse: WarehouseQueryServiceApi
		readonly rulePersistence: AlertRulePersistenceApi
		readonly ruleClaims: AlertRuleClaimsApi
		readonly incidentResolution: AlertIncidentResolution
		readonly notifications: AlertIncidentNotifications
		readonly destinationDelivery: AlertDestinationDeliveryApi
		readonly mobilePush: MobilePushServiceApi
		readonly workerId: string
	}) => {
		const {
			database,
			runtime,
			warehouse,
			rulePersistence,
			ruleClaims,
			incidentResolution,
			notifications,
			destinationDelivery,
			mobilePush,
			workerId,
		} = options
		const evaluator = makeAlertRuleEvaluator({
			runtime,
			uptimeAlerts,
			// Open incidents, and flow episodes that have not opened one yet.
			openGroupKeys: (orgId, ruleId) =>
				makeDbExecute(
					database,
					"AlertEvaluation",
					makePersistenceError,
				)((db) =>
					Effect.all([
						db.run(
							PG.from(AlertIncidents)
								.select("groupKey")
								.where(($) => [$.orgId.eq(orgId), $.ruleId.eq(ruleId), $.status.eq("open")]),
						),
						db.run(
							PG.from(AlertRuleStates)
								.select("groupKey")
								.where(($) => [
									$.orgId.eq(orgId),
									$.ruleId.eq(ruleId),
									$.signalSince.isNotNull(),
								]),
						),
					]),
				).pipe(
					Effect.map(([incidents, episodes]) =>
						Arr.dedupe(
							Arr.filterMap([...incidents, ...episodes], ({ groupKey }) =>
								groupKey === null ? Result.failVoid : Result.succeed(groupKey),
							),
						),
					),
				),
			sloAlerts,
			costBudgets,
			auditTrail,
			queryEngine,
		})
		const evaluationProcessor = makeAlertEvaluationProcessor({
			database,
			runtime,
			starter,
			ruleClaims,
			notifications,
			incidentResolution,
		})
		const ruleOperations = makeAlertRuleOperations({
			database,
			runtime,
			queryEngine,
			warehouse,
			destinationDelivery,
			rulePersistence,
			notifications,
			evaluator,
			incidentResolution,
		})
		const schedulerPrefetch = makeAlertSchedulerPrefetch({
			database,
			runtime,
			warehouse,
		})
		const scheduler = makeAlertScheduler({
			database,
			runtime,
			workerId,
			orgChSettings,
			mobilePush,
			rulePersistence,
			ruleClaims,
			evaluator,
			evaluationProcessor,
			incidentResolution,
			schedulerPrefetch,
		})

		return { ruleOperations, scheduler }
	}
})

export class AlertEvaluation extends Context.Service<AlertEvaluation>()(
	"@maple/backend/services/AlertEvaluation",
	{ make },
) {}
