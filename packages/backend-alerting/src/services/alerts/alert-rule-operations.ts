import { highestBreachedLevel } from "@maple/alerting-core"
import {
	alertIntervalsFitting,
	alertQueryLimits,
	alertRuleIntervalMinutes,
	ENGINE_UNGROUPED_GROUP_KEY,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
	snapAlertWindowEndMs,
} from "@maple/query-engine"
import { CompiledAlertQueryPlan } from "@maple/domain/query-engine"
import {
	type AlertDestinationId,
	AlertEvaluationResult,
	AlertForbiddenError,
	AlertQueryTiming,
	type AlertRuleDocument,
	AlertRulePreviewFiringSpan,
	AlertRulePreviewPoint,
	type AlertRulePreviewRequest,
	AlertRulePreviewResponse,
	AlertRulePreviewSeries,
	type AlertRuleUpsertRequest,
	type AlertValidationError,
	type OrgId,
	type QueryEngineTimeoutError,
	type QueryEngineValidationError,
	type UserId,
	type WarehouseQueryPathError,
	isManagedSignalType,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations, type AlertDestinationRow } from "@maple/db/tables"
import * as Policy from "@maple/domain/policy"
import {
	Number as Num,
	Array as Arr,
	Cause,
	DateTime,
	Effect,
	Exit,
	Fiber,
	HashSet,
	Option,
	Order,
	Struct,
} from "effect"
import type { DatabaseApi } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import type { QueryEngineServiceApi } from "@maple/backend-core/warehouse/QueryEngineService"
import type { WarehouseQueryServiceApi } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { evaluationErrorKind, isQueryEngineTimeout, isQueryLimitFailure } from "./alert-evaluation-errors"
import { ABSENT_GROUP_MEMORY_MS } from "./absent-groups"
import { simulateFiringSpans } from "./alert-firing-spans"
import { makePersistenceError } from "@maple/backend-notifications/alert-persistence"
import { resolveSignalDisplay } from "@maple/backend-notifications/alert-signal-display"
import {
	isGroupedPlan,
	tracksAbsentGroups,
	makeAlertValidationError as makeValidationError,
	managedRuleMessage,
	perServiceRules,
	planEvaluateSource,
	toStorageGroupKey,
	type NormalizedRule,
} from "./AlertRuleModel"
import type { AlertRuntimeApi } from "@maple/backend-notifications/AlertRuntime"
import type { AnomalyAlertObservation, AnomalyAlertSourceApi } from "./anomaly/AnomalyAlertSource"
import type { AlertDestinationDeliveryApi } from "@maple/backend-notifications/AlertDestinationDelivery"
import type { AlertIncidentNotifications } from "./alert-incident-notifications"
import type { AlertIncidentResolution, AlertRulePersistenceApi } from "./alert-incident-resolution"
import type { AlertRuleEvaluator } from "./alert-rule-evaluator"
import {
	applyEvaluationLogic,
	decodeAlertRuleIdSync,
	decodeIsoDateTimeStringSync,
	EMPTY_OBSERVATION,
	type EvaluatedRule,
} from "./alert-service-shared"

const ALERT_TEST_DELIVERY_CONCURRENCY = 5

/**
 * Cap on how many evaluation windows a rule preview replays.
 *
 * One bucket is one evaluation window, so the cap is what decides whether the
 * preview covers the range the user picked. At 200 it did not: the create
 * form's default (5-minute window, last 24h) needs 288 and the 1-minute window
 * needs 1440, so the common case silently charted only the newest slice of a
 * full-width axis. 1500 covers every window/range pair the pickers can produce
 * up to 24h, plus the coarser windows over 7d and 30d, and still bounds the
 * response for the pathological combinations (1-minute windows over 30 days),
 * which clamp and say so via `truncatedToStart`.
 */
const MAX_PREVIEW_BUCKETS = 1500

/** The most checks of raw SQL one replay evaluates: 2 days of a check a minute. */
const MAX_REPLAYED_CHECKS = 3000

// Previews of raw SQL run under the longest interval's limit: they read many windows at
// once, and say whether one check fits the rule's own limit through `queryTiming`.
const PREVIEW_RAW_INTERVAL_MINUTES = 60

export interface AlertPreviewOptions {
	/**
	 * Evaluate raw SQL at every check, as the scheduler does, instead of once over the range. It works
	 * without a time bucket and says exactly when the rule would have fired, but is much heavier.
	 */
	readonly replayChecks?: boolean
}

/** The rule as it would judge an empty window with alert-on-no-data off: a skipped check. */
const skippingNoData = (rule: NormalizedRule): NormalizedRule => ({
	...rule,
	compiledPlan: new CompiledAlertQueryPlan({ ...rule.compiledPlan, noDataBehavior: "skip" }),
})

/**
 * Rule operations that cross persistence, evaluation, and notification dispatch: `updateRule`,
 * `testRule`, and `previewRule`.
 */
export const makeAlertRuleOperations = (options: {
	readonly database: DatabaseApi
	readonly runtime: AlertRuntimeApi
	readonly queryEngine: QueryEngineServiceApi
	readonly warehouse: Pick<WarehouseQueryServiceApi, "warmRoute">
	readonly anomalyAlerts: AnomalyAlertSourceApi
	readonly destinationDelivery: AlertDestinationDeliveryApi
	readonly rulePersistence: AlertRulePersistenceApi
	readonly notifications: AlertIncidentNotifications
	readonly evaluator: AlertRuleEvaluator
	readonly incidentResolution: AlertIncidentResolution
}) => {
	const {
		database,
		runtime,
		queryEngine,
		warehouse,
		anomalyAlerts,
		destinationDelivery,
		rulePersistence,
		notifications,
		evaluator,
		incidentResolution,
	} = options
	const { sendImmediateNotification } = destinationDelivery
	const { normalizeRule, requireRulePermissions, requireDestinationIds, requireRuleRow, upsertRuleRow } =
		rulePersistence
	const { resolveNotificationLinkUrl } = notifications
	const { evaluateRule } = evaluator
	const { announceRetiredIncidents } = incidentResolution
	const now = runtime.now
	const makeUuid = () => runtime.makeUuid()
	const dbExecute = makeDbExecute(database, "AlertsService", makePersistenceError)

	const updateRule = Effect.fn("AlertsService.updateRule")(function* (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		ruleId: AlertRuleDocument["id"],
		request: AlertRuleUpsertRequest,
	) {
		yield* Effect.annotateCurrentSpan({
			orgId,
			"tenant.userId": userId,
			"maple.alert.rule_id": ruleId,
		})
		yield* requireRulePermissions(permissions, request.signalType)
		const oldRow = yield* requireRuleRow(orgId, ruleId)
		if (isManagedSignalType(oldRow.signalType)) {
			return yield* makeValidationError(managedRuleMessage(oldRow.signalType))
		}
		const { document: result } = yield* upsertRuleRow(
			orgId,
			userId,
			ruleId,
			request,
			(normalized, retired, timestamp) =>
				announceRetiredIncidents(orgId, normalized, retired, timestamp, null),
		)
		return result
	})

	const testRule = Effect.fn("AlertsService.testRule")(function* (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: AlertRuleUpsertRequest,
		sendNotification = false,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "tenant.userId": userId })
		yield* requireRulePermissions(permissions, request.signalType)
		const normalized = yield* normalizeRule(orgId, request)
		yield* requireDestinationIds(orgId, normalized.destinationIds)

		let evaluation: EvaluatedRule
		// An unsaved anomaly rule has no anomalies assigned yet, so it reads every open one in
		// its scope; the most severe is the result, and none in scope is healthy, not no-data.
		if (normalized.signalType === "anomaly") {
			const observations = yield* anomalyAlerts.observeScope(orgId, normalized)
			const worst = Arr.head(
				Arr.sort(
					observations,
					Order.flip(
						Order.mapInput(Order.Number, (observed: AnomalyAlertObservation) => observed.value),
					),
				),
			)
			evaluation = applyEvaluationLogic(
				normalized,
				{
					value: Option.match(worst, { onNone: () => 0, onSome: (o) => o.value }),
					sampleCount: 1,
					hasData: true,
				},
				Option.match(worst, {
					onNone: () => "No open anomaly in this rule's scope",
					onSome: (o) => o.detail,
				}),
			)
		} else if (normalized.serviceNames.length > 1) {
			const serviceRules = yield* perServiceRules(normalized)
			const results = yield* Effect.forEach(
				serviceRules,
				({ rule }) =>
					Effect.gen(function* () {
						const observations = yield* evaluateRule(orgId, rule)
						return observations[0]?.evaluation ?? applyEvaluationLogic(rule, EMPTY_OBSERVATION)
					}),
				{ concurrency: 5 },
			)
			evaluation =
				Option.getOrUndefined(Arr.findFirst(results, (r) => r.status === "breached")) ??
				results[0] ??
				applyEvaluationLogic(normalized, EMPTY_OBSERVATION)
		} else {
			// Uniform grouped/ungrouped path — mirrors runSchedulerTick: the
			// compiled plan decides groupedness, and a breaching group (if any)
			// wins so the test reflects what the scheduler would fire on.
			const allResults = yield* evaluateRule(orgId, normalized)
			const excludeSet = HashSet.fromIterable(normalized.excludeServiceNames)
			// A rule that watches its groups fires for one it has seen. A test has seen none,
			// so an empty result reads as no data, not as a breach under no group.
			const tracked = tracksAbsentGroups(normalized.compiledPlan)
			const results = Arr.filter(
				allResults,
				(r) =>
					!(isGroupedPlan(normalized.compiledPlan) && HashSet.has(excludeSet, r.groupKey)) &&
					!(tracked && r.evaluation.derivedFromNoData),
			)
			const breached = Option.getOrUndefined(
				Arr.findFirst(results, (r) => r.evaluation.status === "breached"),
			)
			evaluation =
				breached?.evaluation ??
				results[0]?.evaluation ??
				applyEvaluationLogic(tracked ? skippingNoData(normalized) : normalized, EMPTY_OBSERVATION)
		}

		if (sendNotification) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.in_(...normalized.destinationIds)]),
				),
			)
			const byId = new Map(Arr.map(rows, (row) => [row.id, row]))
			const enabledDestinations = Arr.filter(
				Arr.map(normalized.destinationIds, (id) => ({ id, row: byId.get(id) })),
				(d): d is { id: AlertDestinationId; row: AlertDestinationRow } =>
					d.row != null && d.row.enabled,
			)

			const sentAtMs = yield* now
			yield* Effect.forEach(
				enabledDestinations,
				({ id: destinationId, row: destination }) =>
					sendImmediateNotification(destination, {
						// One key per press: a provider deduping on it would swallow a repeated test.
						deliveryKey: `${orgId}:${destinationId}:rule-test:${makeUuid()}`,
						ruleId: decodeAlertRuleIdSync(makeUuid()),
						ruleName: normalized.name,
						groupKey: null,
						signalType: normalized.signalType,
						signalDisplay: resolveSignalDisplay(normalized),
						severity: normalized.severity,
						comparator: normalized.comparator,
						threshold: normalized.threshold,
						thresholdUpper: normalized.thresholdUpper,
						windowMinutes: normalized.windowMinutes,
						eventType: "test",
						incidentId: null,
						incidentStatus: "resolved",
						dedupeKey: `${orgId}:${destinationId}:rule-test`,
						value: evaluation.value,
						sampleCount: evaluation.sampleCount,
						template: normalized.notificationTemplate,
						linkUrl: resolveNotificationLinkUrl(normalized, null, null),
						sentAtMs,
					}),
				{ concurrency: ALERT_TEST_DELIVERY_CONCURRENCY },
			)
		}

		return new AlertEvaluationResult(evaluation)
	})

	/**
	 * Times one check of a raw SQL rule on the latest window under the top interval's
	 * limit, so the editor can say which intervals the query fits. Evaluation is not
	 * cached, so the time is the query's own. Null when it fails for another reason:
	 * the preview's series query reports that.
	 */
	const probeQueryTiming = Effect.fn("AlertsService.probeQueryTiming")(function* (
		orgId: OrgId,
		rule: NormalizedRule,
	) {
		const probeLimitMs = Num.multiply(alertQueryLimits(PREVIEW_RAW_INTERVAL_MINUTES).timeSeconds, 1000)
		const probeNow = yield* now
		const endMs = snapAlertWindowEndMs(probeNow)
		const source = yield* planEvaluateSource(rule.compiledPlan, {
			windowMinutes: rule.windowMinutes,
			evaluationIntervalMinutes: PREVIEW_RAW_INTERVAL_MINUTES,
		})
		const startedAt = yield* now
		const exit = yield* Effect.exit(
			queryEngine.evaluate(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
				startTime: formatWarehouseDateTime(
					Num.subtract(endMs, Num.multiply(rule.windowMinutes, 60_000)),
				),
				endTime: formatWarehouseDateTime(endMs),
				source,
				reducer: rule.compiledPlan.reducer,
				sampleCountStrategy: rule.compiledPlan.sampleCountStrategy,
			}),
		)
		const currentTimeMs = yield* now
		const elapsedMs = Num.subtract(currentTimeMs, startedAt)
		const failure = Exit.isFailure(exit)
			? Option.match(Cause.findErrorOption(exit.cause), {
					onNone: () => "other" as const,
					// The engine's own 30s ceiling is a query that did not finish either.
					onSome: (error) =>
						isQueryEngineTimeout(error)
							? ("query_too_slow" as const)
							: evaluationErrorKind(error),
				})
			: null
		if (failure !== null && failure !== "query_too_slow" && failure !== "query_too_much_memory") {
			yield* Effect.logWarning("Alert preview query timing failed").pipe(
				Effect.annotateLogs({ orgId, ruleId: rule.id, errorKind: failure }),
			)
			return undefined
		}
		const intervalMinutes = alertRuleIntervalMinutes(rule)
		yield* Effect.annotateCurrentSpan({
			"maple.alert.query_timing.elapsed_ms": elapsedMs,
			"maple.alert.query_timing.failure": failure ?? "none",
		})
		return new AlertQueryTiming({
			elapsedMs: failure === null ? elapsedMs : null,
			failure,
			probeLimitMs,
			intervalMinutes,
			limitMs: Num.multiply(alertQueryLimits(intervalMinutes).timeSeconds, 1000),
			// Within the window, since validation refuses a longer interval.
			fitsIntervalMinutes:
				failure === null
					? Arr.filter(alertIntervalsFitting(elapsedMs), (minutes) => minutes <= rule.windowMinutes)
					: [],
		})
	})

	/**
	 * Evaluator-faithful preview of a rule over a time range. Runs the exact
	 * compiled plan the scheduler runs, at the evaluator's tumbling
	 * `windowMinutes` buckets, and simulates the consecutive-breach state
	 * machine to report when the rule would have fired. One bucket == one
	 * evaluation window, so what this returns is what the tracking chart
	 * shows once the rule is live.
	 *
	 * Fidelity caveat: the live scheduler slides its window every check
	 * (`alertRuleIntervalMinutes`) while the preview uses tumbling
	 * windows, so `wouldFire` spans are approximate between bucket boundaries. `replayChecks`
	 * evaluates raw SQL at the checks themselves.
	 */
	const previewRule = Effect.fn("AlertsService.previewRule")(function* (
		orgId: OrgId,
		permissions: Policy.Grants,
		request: AlertRulePreviewRequest,
		{ replayChecks = false }: AlertPreviewOptions = {},
	): Effect.fn.Return<
		AlertRulePreviewResponse,
		| AlertValidationError
		| AlertForbiddenError
		| QueryEngineValidationError
		| QueryEngineTimeoutError
		| WarehouseQueryPathError
	> {
		yield* Effect.annotateCurrentSpan("orgId", orgId)
		// The series are telemetry, whatever else the caller may do with alerts.
		yield* Policy.check(
			permissions,
			"telemetry:read",
			(denial) => new AlertForbiddenError({ message: denial.message }),
		)
		const normalized = yield* normalizeRule(orgId, request.rule, {
			forPreview: true,
		})
		if (normalized.signalType === "anomaly") {
			return yield* makeValidationError("Anomaly rules have no query to preview")
		}
		const plan = normalized.compiledPlan

		// A raw-SQL preview runs the author's ClickHouse once, as Explore does, so it takes
		// `query:sql`. Only saving the rule (which runs it every check) needs `alerts:manage`.
		if (plan.kind === "raw_sql") {
			yield* Policy.check(
				permissions,
				"query:sql",
				(denial) => new AlertForbiddenError({ message: denial.message }),
			)
		}
		// Alongside the series query, which spans many windows and so says nothing about one check.
		const queryTiming = yield* Effect.forkChild(
			plan.kind === "raw_sql" ? probeQueryTiming(orgId, normalized) : Effect.undefined,
		)

		const windowMs = Num.multiply(normalized.windowMinutes, 60_000)
		const requestedStartMs = parseWarehouseDateTime(request.startTime)
		const requestedEndMs = parseWarehouseDateTime(request.endTime)
		if (
			!Number.isFinite(requestedStartMs) ||
			!Number.isFinite(requestedEndMs) ||
			requestedEndMs <= requestedStartMs
		) {
			return yield* makeValidationError("Invalid preview time range")
		}

		// Tumbling windows aligned to the epoch — the same alignment the CH
		// timeseries bucketing (toStartOfInterval) uses, so the preview grid
		// lines up with the rows evaluateSeries returns.
		const endMs = Num.multiply(Math.floor(Num.divideUnsafe(requestedEndMs, windowMs)), windowMs)
		const alignedStartMs = Num.multiply(
			Math.floor(Num.divideUnsafe(requestedStartMs, windowMs)),
			windowMs,
		)
		const maxBuckets = MAX_PREVIEW_BUCKETS
		const minStartMs = Num.subtract(endMs, Num.multiply(maxBuckets, windowMs))
		const startMs = Num.ReducerMax.combine(alignedStartMs, minStartMs)
		if (Num.subtract(endMs, startMs) < windowMs) {
			return yield* makeValidationError("Preview range must span at least one evaluation window")
		}
		const truncatedToStart =
			alignedStartMs < minStartMs
				? decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(startMs)))
				: null

		const bucketStarts: number[] = []
		for (let t = startMs; Num.sum(t, windowMs) <= endMs; t = Num.sum(t, windowMs)) {
			bucketStarts.push(t)
		}

		// The trailing in-progress window [endMs, requestedEndMs) — evaluated as a
		// provisional bucket keyed at endMs so the chart reaches "now" instead of
		// dropping up to a full window of the freshest data. Its rows land in the
		// epoch-aligned bucket starting at endMs, so the series query just extends.
		const hasPartialBucket = Num.subtract(requestedEndMs, endMs) >= 60_000
		const queryEndMs = hasPartialBucket ? requestedEndMs : endMs
		// A replay walks the rule's own checks instead, each over its whole window.
		const replaysChecks = replayChecks && plan.kind === "raw_sql"
		const checkMs = Num.multiply(alertRuleIntervalMinutes(normalized), 60_000)
		const checkFrom = (ms: number) => Num.multiply(Math.ceil(Num.divideUnsafe(ms, checkMs)), checkMs)
		const firstCheckMs = Num.max(
			checkFrom(requestedStartMs),
			checkFrom(Num.subtract(requestedEndMs, Num.multiply(MAX_REPLAYED_CHECKS, checkMs))),
		)
		const pointMs = replaysChecks ? checkMs : windowMs
		const pointBuckets = replaysChecks
			? Arr.makeBy(
					Num.increment(
						Math.floor(Num.divideUnsafe(Num.subtract(requestedEndMs, firstCheckMs), checkMs)),
					),
					(index) => Num.sum(firstCheckMs, Num.multiply(index, checkMs)),
				)
			: hasPartialBucket
				? Arr.append(bucketStarts, endMs)
				: bucketStarts
		const truncation = !replaysChecks
			? truncatedToStart
			: firstCheckMs > checkFrom(requestedStartMs)
				? decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(firstCheckMs)))
				: null

		yield* Effect.annotateCurrentSpan({
			orgId,
			"maple.alert.plan_kind": plan.kind,
			"maple.alert.window_minutes": normalized.windowMinutes,
			"maple.alert.preview.buckets": pointBuckets.length,
			"maple.alert.preview.has_partial_bucket": hasPartialBucket,
			"maple.alert.preview.replays_checks": replaysChecks,
		})

		// Raw per-(group, bucket) observations; buckets missing here are
		// no-data windows and get filled from the grid below.
		interface PreviewObs {
			readonly value: number | null
			readonly sampleCount: number
			readonly hasData: boolean
		}
		const obsByGroup = new Map<string, Map<number, PreviewObs>>()
		const record = (groupKey: string, bucketMs: number, obs: PreviewObs) => {
			let buckets = obsByGroup.get(groupKey)
			if (!buckets) {
				buckets = new Map()
				obsByGroup.set(groupKey, buckets)
			}
			buckets.set(bucketMs, obs)
		}

		if (normalized.serviceNames.length > 1) {
			// Mirror the scheduler's multi-service mode: independent per-service
			// plans, groupKey = service name.
			const serviceRules = yield* perServiceRules(normalized)
			const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
			if (serviceRules.length > 1) {
				yield* warehouse.warmRoute(tenant)
			}
			yield* Effect.forEach(
				serviceRules,
				({ groupKey, rule }) =>
					Effect.gen(function* () {
						const observations = yield* queryEngine.evaluateSeries(tenant, {
							startTime: formatWarehouseDateTime(startMs),
							endTime: formatWarehouseDateTime(queryEndMs),
							source: yield* planEvaluateSource(rule.compiledPlan, rule),
							reducer: rule.compiledPlan.reducer,
							sampleCountStrategy: rule.compiledPlan.sampleCountStrategy,
						})
						for (const obs of observations) {
							record(groupKey, parseWarehouseDateTime(obs.bucket), {
								value: obs.value,
								sampleCount: obs.sampleCount,
								hasData: obs.sampleCount > 0,
							})
						}
					}),
				{ concurrency: 4 },
			)
		} else {
			const source = yield* planEvaluateSource(
				plan,
				plan.kind === "raw_sql"
					? { ...normalized, evaluationIntervalMinutes: PREVIEW_RAW_INTERVAL_MINUTES }
					: normalized,
			)
			const charted = yield* queryEngine
				.evaluateSeries(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), {
					startTime: formatWarehouseDateTime(replaysChecks ? firstCheckMs : startMs),
					endTime: formatWarehouseDateTime(replaysChecks ? requestedEndMs : queryEndMs),
					source,
					reducer: plan.reducer,
					sampleCountStrategy: plan.sampleCountStrategy,
					...(replaysChecks ? { checksEveryMs: checkMs } : undefined),
				})
				.pipe(
					// A query without a time bucket answers once for the whole range, so it has no
					// per-window series to chart; the scheduler still evaluates it per window.
					Effect.map((observations) => ({
						observations,
						failure: Arr.some(observations, (obs) => obs.untimed === true)
							? ("not_time_grouped" as const)
							: null,
					})),
					// A raw query too heavy to chart the whole range still gets its one-check timing back.
					Effect.catchIf(
						(error) =>
							plan.kind === "raw_sql" &&
							(isQueryLimitFailure(evaluationErrorKind(error)) ||
								(replaysChecks && isQueryEngineTimeout(error))),
						(error) =>
							Effect.succeed({
								observations: [],
								failure:
									evaluationErrorKind(error) === "query_too_much_memory"
										? ("query_too_much_memory" as const)
										: ("query_too_slow" as const),
							}),
					),
				)
			if (charted.failure !== null) {
				const timing = yield* Fiber.join(queryTiming)
				return new AlertRulePreviewResponse({
					bucketSeconds: Num.divideUnsafe(windowMs, 1000),
					windowMinutes: normalized.windowMinutes,
					threshold: normalized.threshold,
					thresholdUpper: normalized.thresholdUpper,
					thresholds: normalized.thresholds,
					comparator: normalized.comparator,
					truncatedToStart: truncation,
					series: [],
					wouldFire: [],
					seriesFailure: charted.failure,
					...Option.match(Option.fromUndefinedOr(timing), {
						onNone: () => undefined,
						onSome: (timing) => ({ queryTiming: timing }),
					}),
				})
			}
			const observations = charted.observations
			const excludeSet = HashSet.fromIterable(normalized.excludeServiceNames)
			// Preview must key its series exactly as the scheduler stores them,
			// or the preview chart and the tracking chart disagree on the
			// ungrouped series' name.
			for (const obs of observations) {
				if (HashSet.has(excludeSet, obs.groupKey)) continue
				record(toStorageGroupKey(plan, obs.groupKey), parseWarehouseDateTime(obs.bucket), {
					value: obs.value,
					sampleCount: obs.sampleCount,
					hasData: obs.sampleCount > 0,
				})
			}
		}

		// The scheduler observes *something* every tick: an empty result becomes one
		// no-data observation (per service in multi-service mode), keyed as storage
		// keys it. Chart that series too, or a query matching nothing previews as nothing.
		if (normalized.serviceNames.length > 1) {
			for (const serviceName of normalized.serviceNames) {
				if (!obsByGroup.has(serviceName)) obsByGroup.set(serviceName, new Map())
			}
		} else if (obsByGroup.size === 0) {
			obsByGroup.set(toStorageGroupKey(plan, ENGINE_UNGROUPED_GROUP_KEY), new Map())
		}

		const NO_DATA: PreviewObs = {
			value: null,
			sampleCount: 0,
			hasData: false,
		}
		const iso = (ms: number) => decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

		// A rule with a group-by that alerts on no data checks a group it has seen as an
		// empty window once it goes missing; before its first data it is not a group yet.
		const tracked = tracksAbsentGroups(plan)
		// Any other grouped rule never evaluates a group that is missing from a tick; with
		// alert-on-no-data it breaches only when the whole result is empty, under the
		// engine's ungrouped key. Model both so per-group gaps do not read as breaches.
		const groupedAlert = isGroupedPlan(plan) && plan.noDataBehavior === "alert" && !tracked
		const skipGapsRule = skippingNoData(normalized)
		const emptyKey = toStorageGroupKey(plan, ENGINE_UNGROUPED_GROUP_KEY)
		if (groupedAlert && !obsByGroup.has(emptyKey)) {
			const emptyTicks = Arr.filter(
				pointBuckets,
				(bucketMs) =>
					!Arr.some([...obsByGroup.values()], (buckets) => buckets.get(bucketMs)?.hasData === true),
			)
			if (emptyTicks.length > 0) obsByGroup.set(emptyKey, new Map())
		}

		const perGroup = yield* Effect.forEach(obsByGroup, ([groupKey, buckets]) =>
			Effect.gen(function* () {
				const isEmptyResultSeries = groupedAlert && groupKey === emptyKey && buckets.size === 0
				const tickHasData = (bucketMs: number) =>
					Arr.some([...obsByGroup.values()], (other) => other.get(bucketMs)?.hasData === true)
				// Every window in the grid, judged by the same `applyEvaluationLogic`
				// the scheduler runs per tick — no-data windows included, filled from
				// `NO_DATA` so a gap is an evaluated skip rather than a missing point.
				// A tracked group is expected from its first data until it has been silent for
				// the rule's memory. Outside that its windows are skipped, as the scheduler has no row.
				const [, evaluations] = Arr.mapAccum(
					pointBuckets,
					Option.none<number>(),
					(reported, bucketMs) => {
						const obs = buckets.get(bucketMs) ?? NO_DATA
						const lastReported = obs.hasData ? Option.some(bucketMs) : reported
						const forgotten =
							tracked &&
							Option.exists(
								lastReported,
								(last) => Num.subtract(bucketMs, last) > ABSENT_GROUP_MEMORY_MS,
							)
						const notExpected = tracked && (Option.isNone(lastReported) || forgotten)
						const evaluation: EvaluatedRule = isEmptyResultSeries
							? tickHasData(bucketMs)
								? // Groups reported this tick: the empty-result incident resolves.
									{
										...Struct.omit(applyEvaluationLogic(skipGapsRule, NO_DATA), [
											"skipReason",
										]),
										status: "healthy",
									}
								: applyEvaluationLogic(normalized, NO_DATA)
							: (groupedAlert && !buckets.has(bucketMs)) || notExpected
								? applyEvaluationLogic(skipGapsRule, NO_DATA)
								: applyEvaluationLogic(normalized, obs)
						return [
							lastReported,
							{
								bucketMs,
								evaluation,
								sampleCount: obs.sampleCount,
								provisional: hasPartialBucket && !replaysChecks && bucketMs === endMs,
								forgotten,
							},
						] as const
					},
				)

				const groupSeries = new AlertRulePreviewSeries({
					groupKey,
					points: Arr.map(evaluations, ({ bucketMs, evaluation, sampleCount, provisional }) => {
						const level = highestBreachedLevel(evaluation.levels)
						return new AlertRulePreviewPoint({
							bucket: iso(bucketMs),
							value: evaluation.value,
							sampleCount,
							status: evaluation.status,
							...(level === null ? undefined : { level }),
							...Option.match(Option.fromUndefinedOr(evaluation.skipReason), {
								onNone: () => undefined,
								onSome: (skipReason) => ({ skipReason }),
							}),
							...(provisional ? { provisional } : undefined),
						})
					}),
				})

				// The would-fire shading is the scheduler's own state machine replayed
				// over the series — not a second implementation of it.
				const spans = yield* simulateFiringSpans(evaluations, normalized, pointMs)
				return {
					series: groupSeries,
					wouldFire: Arr.map(
						spans,
						(span) =>
							new AlertRulePreviewFiringSpan({
								groupKey,
								start: iso(span.startMs),
								end: iso(span.endMs),
								severity: span.severity,
							}),
					),
				}
			}),
		)
		const series = Arr.map(perGroup, (group) => group.series)
		const wouldFire = Arr.flatMap(perGroup, (group) => group.wouldFire)

		yield* Effect.annotateCurrentSpan({
			"result.seriesCount": series.length,
			"result.wouldFireCount": wouldFire.length,
		})

		const timing = yield* Fiber.join(queryTiming)
		return new AlertRulePreviewResponse({
			bucketSeconds: Num.divideUnsafe(pointMs, 1000),
			windowMinutes: normalized.windowMinutes,
			threshold: normalized.threshold,
			thresholdUpper: normalized.thresholdUpper,
			thresholds: normalized.thresholds,
			comparator: normalized.comparator,
			truncatedToStart: truncation,
			series,
			wouldFire,
			...Option.match(Option.fromUndefinedOr(timing), {
				onNone: () => undefined,
				onSome: (timing) => ({ queryTiming: timing }),
			}),
		})
	})

	return { updateRule, testRule, previewRule } as const
}
