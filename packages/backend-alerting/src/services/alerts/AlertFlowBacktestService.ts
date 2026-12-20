/**
 * Alert flow backtests: replays a graph (saved or a draft) over the last days of its signal
 * rules' checks. Reads `alert_checks` and, for deploy gates, new service versions; the replay
 * itself is pure (`@maple/alerting-core/flow-backtest`). No side effects.
 */
import {
	type BacktestDeploy,
	breachEpisodes,
	DEFAULT_BACKTEST_DAYS,
	MAX_BACKTEST_DAYS,
	replayFlow,
} from "@maple/alerting-core/flow-backtest"
import { flowRuleIds } from "@maple/alerting-core/flows"
import {
	AlertFlowBacktestResult,
	AlertFlowInvalidError,
	type AlertFlowsDisabledError,
	type AlertFlowGraph,
	AlertGroupBy,
	type AlertPersistenceError,
	AlertSeverity,
	AlertThresholds,
	type OrgId,
} from "@maple/domain/http"
import type { ManagedWarehouseError } from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertRules } from "@maple/db/tables"
import { CH } from "@maple/query-engine"
import { Number as Num, Array as Arr, Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { validateAlertFlow } from "./alert-flow-validation"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { AlertRuntime } from "@maple/backend-notifications/AlertRuntime"

const DAY_MS = 86_400_000
/** Releases are read this far before the window, so a version already running then is no deploy. */
const DEPLOY_HISTORY_MS = DAY_MS

const decodeSeverity = Schema.decodeUnknownOption(AlertSeverity)
const decodeGroupBy = Schema.decodeUnknownOption(Schema.fromJsonString(AlertGroupBy))
const decodeThresholds = Schema.decodeUnknownOption(AlertThresholds)

const RECOVERY_NOTE =
	"Recovery values are approximated: checks record a value inside a recovery band as healthy, so replayed breaches can end before the rule would recover."

/** Whether any tier holds open past its trigger until a recovery value is crossed. */
const hasRecoveryBand = (thresholdsJson: unknown): boolean =>
	Option.match(decodeThresholds(thresholdsJson), {
		onNone: () => false,
		onSome: (tiers) => Arr.some(tiers, (tier) => tier.recoveryValue !== null),
	})

export interface AlertFlowBacktestServiceApi {
	readonly backtest: (
		orgId: OrgId,
		graph: AlertFlowGraph,
		days?: number,
	) => Effect.Effect<
		AlertFlowBacktestResult,
		AlertPersistenceError | AlertFlowsDisabledError | AlertFlowInvalidError | ManagedWarehouseError
	>
}

const deployServices = (graph: AlertFlowGraph): Option.Option<ReadonlyArray<string | null>> => {
	const services = Arr.flatMap(graph.nodes, (node) =>
		node.kind === "gate"
			? Arr.flatMap(node.conditions, (c) => (c.type === "deploy" ? [c.service_name] : []))
			: [],
	)
	return Arr.isReadonlyArrayNonEmpty(services) ? Option.some(services) : Option.none()
}

export class AlertFlowBacktestService extends Context.Service<
	AlertFlowBacktestService,
	AlertFlowBacktestServiceApi
>()("@maple/backend/services/alerts/AlertFlowBacktestService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const warehouse = yield* WarehouseQueryService
		const runtime = yield* AlertRuntime
		const featureFlags = yield* OrganizationFeatureFlagsService
		const dbExecute = makeDbExecute(database, "AlertFlowBacktestService", makePersistenceError)

		/** New versions of the gated services, or null when they cannot be read (the gate then passes). */
		const readDeploys = (
			orgId: OrgId,
			services: ReadonlyArray<string | null>,
			since: DateTime.Utc,
			until: DateTime.Utc,
		) => {
			const named = Arr.dedupe(Arr.flatMap(services, (s) => (s === null ? [] : [s])))
			const anyService = Arr.some(services, (s) => s === null)
			return warehouse
				.compiledQuery(
					systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
					CH.compile(
						CH.releasesListQuery(anyService ? {} : { serviceNames: named }),
						{
							orgId,
							startTime: DateTime.makeUnsafe(
								Num.subtract(DateTime.toEpochMillis(since), DEPLOY_HISTORY_MS),
							),
							endTime: until,
						},
						{ rowSchema: CH.releasesListRowSchema },
					),
					{ profile: "aggregation", context: "alertFlowBacktestDeploys" },
				)
				.pipe(
					Effect.map((rows) => ({
						deploys: Arr.flatMap(rows, (row): ReadonlyArray<BacktestDeploy> => {
							const atMs = DateTime.toEpochMillis(row.firstSeen)
							return atMs < DateTime.toEpochMillis(since)
								? []
								: [{ serviceName: row.serviceName, atMs }]
						}),
						// Newest first and capped: a full read lost the window's oldest releases.
						truncated: rows.length >= CH.RELEASES_LIST_CAP,
					})),
					Effect.catch((error) =>
						Effect.andThen(
							Effect.annotateCurrentSpan(
								"maple.alert_flow.backtest.deploys_failed",
								error._tag,
							),
							Effect.logWarning("Alert flow backtest could not read deploys").pipe(
								Effect.annotateLogs({ orgId, error: error._tag, message: error.message }),
							),
						).pipe(Effect.as(null)),
					),
				)
		}

		const backtest = Effect.fn("AlertFlowBacktestService.backtest")(function* (
			orgId: OrgId,
			graph: AlertFlowGraph,
			days: number = DEFAULT_BACKTEST_DAYS,
		) {
			const window = Num.ReducerMin.combine(
				Num.ReducerMax.combine(1, Math.floor(days)),
				MAX_BACKTEST_DAYS,
			)
			yield* Effect.annotateCurrentSpan({
				orgId,
				"maple.alert_flow.nodes": graph.nodes.length,
				"maple.alert_flow.backtest_days": window,
			})
			const validation = yield* validateAlertFlow(dbExecute, featureFlags, orgId, graph)
			if (!validation.valid)
				return yield* new AlertFlowInvalidError({
					message: `The flow has ${validation.issues.length} problem${validation.issues.length === 1 ? "" : "s"}; fix them before backtesting.`,
					issues: validation.issues,
				})

			const ruleIds = flowRuleIds(graph)
			const nowMs = yield* runtime.now
			const since = DateTime.makeUnsafe(Num.subtract(nowMs, Num.multiply(window, DAY_MS)))
			const until = DateTime.makeUnsafe(nowMs)

			const rules = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertRules)
						.select(($) => ({
							id: $.id,
							severity: $.severity,
							consecutiveBreachesRequired: $.consecutiveBreachesRequired,
							breachesOutOf: $.breachesOutOf,
							consecutiveHealthyRequired: $.consecutiveHealthyRequired,
							groupBy: $.groupBy,
							thresholdsJson: $.thresholdsJson,
						}))
						.where(($) => [$.orgId.eq(orgId), $.id.in_(...ruleIds)]),
				),
			)

			const rows = yield* warehouse.compiledQuery(
				systemTenant(orgId, ALERTING_SYSTEM_USER_ID),
				CH.compile(
					CH.flowBacktestChecksQuery({ ruleIds }),
					{ orgId, since, until },
					{ rowSchema: CH.flowBacktestChecksRowSchema },
				),
				{ profile: "list", context: "alertFlowBacktestChecks" },
			)
			const checks = Arr.map(rows, (row) => ({
				ruleId: row.ruleId,
				groupKey: row.groupKey,
				timestampMs: DateTime.toEpochMillis(row.timestamp),
				status: row.status,
				level: row.level,
				observedValue: row.observedValue,
			}))
			const episodes = Arr.flatMap(rules, (rule) =>
				breachEpisodes(checks, {
					ruleId: rule.id,
					consecutiveBreachesRequired: rule.consecutiveBreachesRequired,
					breachesOutOf: rule.breachesOutOf,
					consecutiveHealthyRequired: rule.consecutiveHealthyRequired,
					severity: Option.getOrElse(decodeSeverity(rule.severity), () => "warning" as const),
					groupBy: rule.groupBy === null ? null : Option.getOrNull(decodeGroupBy(rule.groupBy)),
				}),
			)

			const deployRead = yield* Option.match(deployServices(graph), {
				onNone: () => Effect.succeed({ deploys: [], truncated: false }),
				onSome: (services) => readDeploys(orgId, services, since, until),
			})
			const deploys = deployRead === null ? null : deployRead.deploys
			const deploysTruncated = deployRead !== null && deployRead.truncated

			const capped = rows.length >= CH.FLOW_BACKTEST_CHECKS_CAP
			// A capped read covers only up to its last check; steps due after it stay pending.
			const observedThroughMs = capped
				? Option.match(Arr.last(checks), { onNone: () => nowMs, onSome: (c) => c.timestampMs })
				: nowMs
			const outcome = replayFlow({ graph, episodes, deploys, observedThroughMs })
			const recoveryNotes = Arr.some(rules, (rule) => hasRecoveryBand(rule.thresholdsJson))
				? [RECOVERY_NOTE]
				: []
			yield* Effect.annotateCurrentSpan({
				"result.rowCount": rows.length,
				"maple.alert_flow.backtest_runs": outcome.runs,
			})
			return new AlertFlowBacktestResult({
				days: window,
				runs: outcome.runs,
				incidentsOpened: outcome.incidentsOpened,
				ruleIncidents: outcome.ruleIncidents,
				nodes: outcome.nodes,
				edges: outcome.edges,
				stopped: outcome.stopped,
				notes: [
					...outcome.notes,
					...recoveryNotes,
					...(deploysTruncated
						? [
								`Read only the newest ${CH.RELEASES_LIST_CAP} deploys in the window, so deploy gates before them passed. Try fewer days.`,
							]
						: []),
					...(capped
						? [
								`Read the first ${CH.FLOW_BACKTEST_CHECKS_CAP} checks; the end of the window was not replayed. Try fewer days.`,
							]
						: []),
				],
			})
		})

		return { backtest } satisfies AlertFlowBacktestServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(WarehouseQueryService.layer))
}
