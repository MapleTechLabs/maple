import { HttpApiBuilder } from "effect/http-api"
import type {
	AlertCheckDocument,
	AlertRuleDocument,
	AlertRulePreviewResponse,
	AlertThreshold,
	AlertThresholds,
} from "@maple/domain/http"
import {
	AlertRulePreviewRequest,
	AlertRuleUpsertRequest,
	AlertRuleNotFoundError,
	CurrentTenant,
	IsoDateTimeString,
	isRangeComparator,
	QueryBuilderQueryDraftSchema,
} from "@maple/domain/http"
import type {
	V2AlertCheck,
	V2AlertRule,
	V2AlertRuleCreateParams,
	V2AlertRuleMutationResponse,
	V2AlertRulePreviewResult,
	V2AlertRuleUpdateParams,
} from "@maple/domain/http/v2"
import {
	fromV2Threshold,
	MapleApiV2,
	missingReadScopes,
	paginateArray,
	scopeAllows,
	timestamp,
	toV2Threshold,
	V2ParameterInvalid,
} from "@maple/domain/http/v2"
import { AlertForbiddenError } from "@maple/domain/http"
import { Number as Num, Array as Arr, DateTime, Effect, Option, Result, Schema, String as Str } from "effect"
import { Base64Url } from "effect/encoding"
import { auditDiff } from "@/routes/v2/audit-changes"
import { ruleReadFamilies } from "@/routes/v2/alert-rule-read-families"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { recoveryValueFits } from "@maple/backend-alerting/alert-thresholds"
import { timestampMs } from "@maple/backend-platform/time"
import { toCamelKeys, toSnakeKeys } from "./wire-keys"

const decodeIsoDateTime = Schema.decodeUnknownSync(IsoDateTimeString)
const ChecksCursorPartsJson = Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String]))
const decodeChecksCursorParts = Schema.decodeUnknownOption(ChecksCursorPartsJson)
const encodeChecksCursorParts = Schema.encodeSync(ChecksCursorPartsJson)

const encodeChecksCursor = (check: AlertCheckDocument): string =>
	`chk_${Base64Url.encode(encodeChecksCursorParts([check.timestamp, check.groupKey]))}`

const decodeChecksCursor = (value: string | undefined) => {
	if (value === undefined) return Effect.succeed<readonly [string, string] | undefined>(undefined)
	if (!Str.startsWith("chk_")(value)) {
		return Effect.fail(V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" }))
	}
	const decoded = Base64Url.decodeString(Str.slice(4)(value))
	if (Result.isFailure(decoded)) {
		return Effect.fail(V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" }))
	}
	return Effect.fromOption(
		decodeChecksCursorParts(decoded.success).pipe(
			Option.filter(([ts]) => Number.isFinite(timestampMs(ts))),
		),
		() => V2ParameterInvalid.make("Invalid pagination cursor.", { param: "cursor" }),
	)
}

const toV2Rule = (doc: AlertRuleDocument): V2AlertRule => {
	const { txid: _txid, thresholds, ...rest } = doc
	return {
		...toSnakeKeys(rest),
		object: "alert_rule",
		thresholds: Arr.map(thresholds, toV2Threshold),
		alert_on_no_data: doc.noDataBehavior === "alert",
	}
}

/** The wire rule with every audited key present, `anomaly_signals` included when absent. */
const toAuditedRule = (doc: AlertRuleDocument) => {
	const rule = toV2Rule(doc)
	return { ...rule, anomaly_signals: rule.anomaly_signals }
}

/** Update-payload fields diffable through the wire shape (drafts get summarized). */
const ruleAuditDiff = auditDiff<keyof V2AlertRuleUpdateParams & keyof V2AlertRule>({
	fields: [
		"name",
		"notes",
		"notification_template",
		"enabled",
		"thresholds",
		"severity",
		"service_names",
		"exclude_service_names",
		"environments",
		"anomaly_signals",
		"tags",
		"group_by",
		"signal_type",
		"comparator",
		"threshold",
		"threshold_upper",
		"window_minutes",
		"evaluation_interval_minutes",
		"minimum_sample_count",
		"consecutive_breaches_required",
		"breaches_out_of",
		"consecutive_healthy_required",
		"renotify_interval_minutes",
		"apdex_threshold_ms",
		"query_builder_draft",
		"raw_query_sql",
		"raw_query_reducer",
		"alert_on_no_data",
		"destination_ids",
	],
	// Query drafts and raw SQL are config blobs — audit that they changed, not their bodies.
	summarize: { query_builder_draft: "<updated>", raw_query_sql: "<updated>" },
})

const toV2RuleMutationResponse = (doc: AlertRuleDocument): V2AlertRuleMutationResponse => ({
	...toV2Rule(doc),
	...Option.match(Option.fromUndefinedOr(doc.txid), {
		onNone: () => undefined,
		onSome: (txid) => ({ txid }),
	}),
})

const toV2Check = (check: AlertCheckDocument): V2AlertCheck => ({
	object: "alert_check",
	...toSnakeKeys(check),
})

/**
 * The wire draft is an opaque JSON document (keys pass through verbatim);
 * validate it against the real draft schema before it reaches the service.
 */
const decodeDraft = (draft: Record<string, unknown>) =>
	Schema.decodeUnknownEffect(QueryBuilderQueryDraftSchema)(draft).pipe(
		Effect.mapError(() =>
			V2ParameterInvalid.make("query_builder_draft is not a valid query-builder draft document.", {
				param: "query_builder_draft",
			}),
		),
	)

const toUpsertRequest = (
	params: V2AlertRuleCreateParams,
): Effect.Effect<AlertRuleUpsertRequest, ReturnType<typeof V2ParameterInvalid.make>> =>
	Effect.gen(function* () {
		const { thresholds, query_builder_draft, ...rest } = params
		const draftField =
			query_builder_draft === undefined
				? {}
				: query_builder_draft === null
					? { queryBuilderDraft: null }
					: { queryBuilderDraft: yield* decodeDraft(query_builder_draft) }
		return new AlertRuleUpsertRequest({
			...toCamelKeys(rest),
			...Option.match(Option.fromUndefinedOr(thresholds), {
				onNone: () => undefined,
				onSome: (thresholds) => ({ thresholds: Arr.map(thresholds, fromV2Threshold) }),
			}),
			...draftField,
		})
	})

/**
 * `thresholds` replaces the tiers; single-threshold fields edit a one-tier rule in place and
 * are rejected on two tiers. A stored range bound is dropped when the comparator stops being a range.
 */
const mergeThresholds = (
	doc: AlertRuleDocument,
	patch: V2AlertRuleUpdateParams,
	comparator: AlertRuleDocument["comparator"],
): Effect.Effect<AlertThresholds, ReturnType<typeof V2ParameterInvalid.make>> => {
	const fitBound = (tier: AlertThreshold, value: number = tier.value): AlertThreshold => ({
		...tier,
		upper: isRangeComparator(comparator) ? tier.upper : null,
		// A stored recovery value invalidated by a comparator or threshold edit is dropped, not a dead end.
		recoveryValue: recoveryValueFits(comparator, { value, recoveryValue: tier.recoveryValue })
			? tier.recoveryValue
			: null,
	})
	if (patch.thresholds !== undefined) {
		// A tier that leaves out its chain keeps the one stored at the same severity.
		return Effect.succeed(
			Arr.map(patch.thresholds, (tier) =>
				tier.escalation_chain_id !== undefined
					? fromV2Threshold(tier)
					: {
							...fromV2Threshold(tier),
							escalationChainId: Arr.findFirst(
								doc.thresholds,
								(stored) => stored.severity === tier.severity,
							).pipe(
								Option.flatMapNullishOr((stored) => stored.escalationChainId),
								Option.getOrNull,
							),
						},
			),
		)
	}
	// Legacy fields echoed back as read (a client PATCHing the document it fetched) are not edits.
	const echoed = {
		severity: patch.severity === doc.severity,
		threshold: patch.threshold === doc.threshold,
		threshold_upper: patch.threshold_upper === doc.thresholdUpper,
		destination_ids:
			patch.destination_ids !== undefined &&
			patch.destination_ids.length === doc.destinationIds.length &&
			Arr.every(patch.destination_ids, (id) => doc.destinationIds.includes(id)),
	}
	const legacyKeys = Arr.filter(
		["severity", "threshold", "threshold_upper", "destination_ids"] as const,
		(key) => patch[key] !== undefined && !echoed[key],
	)
	if (legacyKeys.length === 0) return Effect.succeed(Arr.map(doc.thresholds, (tier) => fitBound(tier)))
	const [only, ...rest] = doc.thresholds
	if (rest.length > 0) {
		return Effect.fail(
			V2ParameterInvalid.make(
				`This rule has severity tiers; update \`thresholds\` instead of \`${legacyKeys[0]}\`.`,
				legacyKeys[0] === undefined ? {} : { param: legacyKeys[0] },
			),
		)
	}
	const value = patch.threshold ?? only.value
	return Effect.succeed(
		Arr.of({
			...fitBound(only, value),
			severity: patch.severity ?? only.severity,
			value,
			...Option.match(Option.fromUndefinedOr(patch.threshold_upper), {
				onNone: () => undefined,
				onSome: (threshold_upper) => ({ upper: threshold_upper }),
			}),
			destinationIds: patch.destination_ids ?? only.destinationIds,
		}),
	)
}

/**
 * PATCH semantics over the domain full-upsert `updateRule`: overlay the fields
 * present in the patch onto the rule's current state. Read-merge-write — no
 * version check, mirroring the dashboard's behavior.
 */
const mergeUpsertRequest = (
	doc: AlertRuleDocument,
	patch: V2AlertRuleUpdateParams,
): Effect.Effect<AlertRuleUpsertRequest, ReturnType<typeof V2ParameterInvalid.make>> =>
	Effect.gen(function* () {
		const signalType = patch.signal_type ?? doc.signalType
		const comparator = patch.comparator ?? doc.comparator
		const thresholds = yield* mergeThresholds(doc, patch, comparator)
		const queryBuilderDraft =
			signalType !== "builder_query"
				? null
				: patch.query_builder_draft === undefined
					? doc.signalType === "builder_query"
						? doc.queryBuilderDraft
						: null
					: patch.query_builder_draft === null
						? null
						: yield* decodeDraft(patch.query_builder_draft)
		const rawQuerySql =
			signalType !== "raw_query"
				? null
				: patch.raw_query_sql !== undefined
					? patch.raw_query_sql
					: doc.signalType === "raw_query"
						? doc.rawQuerySql
						: null
		const rawQueryReducer =
			signalType !== "raw_query"
				? null
				: patch.raw_query_reducer !== undefined
					? patch.raw_query_reducer
					: doc.signalType === "raw_query"
						? doc.rawQueryReducer
						: null
		return new AlertRuleUpsertRequest({
			name: patch.name ?? doc.name,
			notes: patch.notes !== undefined ? patch.notes : doc.notes,
			notificationTemplate:
				patch.notification_template !== undefined
					? patch.notification_template
					: doc.notificationTemplate,
			enabled: patch.enabled ?? doc.enabled,
			thresholds,
			serviceNames: patch.service_names ?? doc.serviceNames,
			excludeServiceNames: patch.exclude_service_names ?? doc.excludeServiceNames,
			environments: patch.environments ?? doc.environments,
			// Only an anomaly rule has a signal scope; a patch that omits it keeps the rule's.
			...(signalType === "anomaly"
				? { anomalySignals: patch.anomaly_signals ?? doc.anomalySignals ?? [] }
				: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(patch.anomaly_signals), (anomaly_signals) => ({
							anomalySignals: anomaly_signals,
						})),
					)),
			tags: patch.tags ?? doc.tags,
			groupBy: patch.group_by !== undefined ? patch.group_by : doc.groupBy,
			signalType,
			comparator,
			windowMinutes: patch.window_minutes ?? doc.windowMinutes,
			evaluationIntervalMinutes:
				patch.evaluation_interval_minutes !== undefined
					? patch.evaluation_interval_minutes
					: doc.evaluationIntervalMinutes,
			minimumSampleCount: patch.minimum_sample_count ?? doc.minimumSampleCount,
			consecutiveBreachesRequired:
				patch.consecutive_breaches_required ?? doc.consecutiveBreachesRequired,
			breachesOutOf: patch.breaches_out_of !== undefined ? patch.breaches_out_of : doc.breachesOutOf,
			consecutiveHealthyRequired: patch.consecutive_healthy_required ?? doc.consecutiveHealthyRequired,
			renotifyIntervalMinutes: patch.renotify_interval_minutes ?? doc.renotifyIntervalMinutes,
			apdexThresholdMs:
				patch.apdex_threshold_ms !== undefined ? patch.apdex_threshold_ms : doc.apdexThresholdMs,
			queryBuilderDraft,
			rawQuerySql,
			rawQueryReducer,
			alertOnNoData: patch.alert_on_no_data ?? doc.noDataBehavior === "alert",
		})
	})

/**
 * Preview and test run the rule's query and hand back what it measured, grouped by whatever
 * the caller chose: a telemetry read. A scoped key must be able to read that telemetry itself.
 */
const requireRuleReadScopes = (scopes: ReadonlyArray<string> | undefined, rule: AlertRuleUpsertRequest) => {
	const missing = missingReadScopes(scopes, ruleReadFamilies(rule))
	return missing.length === 0
		? Effect.void
		: Effect.fail(
				new AlertForbiddenError({
					message: `Running this rule's query requires ${Arr.join(
						Arr.map(missing, (family) => `"${family}:read"`),
						", ",
					)}, because it returns the telemetry it reads.`,
				}),
			)
}

const toV2PreviewResult = (preview: AlertRulePreviewResponse): V2AlertRulePreviewResult => {
	const { thresholds, series, wouldFire, queryTiming, ...rest } = preview
	return {
		object: "alert_rule.preview",
		...toSnakeKeys(rest),
		thresholds: Arr.map(thresholds, toV2Threshold),
		series: Arr.map(series, (item) => ({
			group_key: item.groupKey,
			points: Arr.map(item.points, toSnakeKeys),
		})),
		would_fire: Arr.map(wouldFire, toSnakeKeys),
		...Option.match(Option.fromUndefinedOr(queryTiming), {
			onNone: () => undefined,
			onSome: (queryTiming) => ({ query_timing: toSnakeKeys(queryTiming) }),
		}),
	}
}

/** Changes a rule as the caller, with its audit entry. */
export const updateRuleWithAudit = Effect.fnUntraced(function* (
	alerts: AlertsService["Service"],
	current: AlertRuleDocument,
	payload: V2AlertRuleUpdateParams,
) {
	const tenant = yield* CurrentTenant.Context
	const request = yield* mergeUpsertRequest(current, payload)
	const updated = yield* alerts.updateRule(
		tenant.orgId,
		tenant.userId,
		tenant.permissions,
		current.id,
		request,
	)

	const before = toAuditedRule(current)
	const after = toAuditedRule(updated)
	// A comparator or legacy threshold edit can clear stored bounds (`upper` / `recovery_value`)
	// even when `thresholds` was omitted from the PATCH payload.
	const boundsCleared =
		payload.thresholds === undefined &&
		Arr.some(
			before.thresholds,
			(tier, index) =>
				tier.recovery_value !== after.thresholds[index]?.recovery_value ||
				(payload.threshold_upper === undefined && tier.upper !== after.thresholds[index]?.upper),
		)
	const auditPayload = boundsCleared ? { ...payload, thresholds: after.thresholds } : payload

	yield* recordHttpAudit("alert_rule.updated", {
		resourceId: updated.id,
		changes: ruleAuditDiff(auditPayload, before, after),
		metadata: { name: updated.name },
	})
	return updated
})

export const HttpV2AlertRulesLive = HttpApiBuilder.group(MapleApiV2, "alertRules", (handlers) =>
	Effect.gen(function* () {
		const alerts = yield* AlertsService
		const readModels = yield* AlertReadModelsService
		const rules = yield* AlertRulesService

		const findRule = (orgId: Parameters<typeof rules.listRules>[0], ruleId: AlertRuleDocument["id"]) =>
			Effect.gen(function* () {
				const response = yield* rules.listRules(orgId)
				const rule = Arr.findFirst(response.rules, (doc) => doc.id === ruleId)
				if (Option.isNone(rule))
					return yield* new AlertRuleNotFoundError({
						message: "No such alert rule.",
						ruleId,
					})
				return rule.value
			})

		return handlers
			.handle("list", ({ query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const response = yield* rules.listRules(tenant.orgId)
					const page = yield* paginateArray(Arr.map(response.rules, toV2Rule), query)
					return { object: "list" as const, ...page }
				}),
			)
			.handle("retrieve", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const rule = yield* findRule(tenant.orgId, params.id)
					return toV2Rule(rule)
				}),
			)
			.handle("create", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const request = yield* toUpsertRequest(payload)
					const created = yield* rules.createRule(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						request,
					)

					yield* recordHttpAudit("alert_rule.created", {
						resourceId: created.id,
						metadata: { name: created.name },
					})

					return toV2RuleMutationResponse(created)
				}),
			)
			.handle("update", ({ params, payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const current = yield* findRule(tenant.orgId, params.id)
					const updated = yield* updateRuleWithAudit(alerts, current, payload)
					return toV2RuleMutationResponse(updated)
				}),
			)
			.handle("delete", ({ params }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const deleted = yield* rules.deleteRule(tenant.orgId, tenant.permissions, params.id)
					yield* recordHttpAudit("alert_rule.deleted", { resourceId: deleted.id })

					return {
						id: deleted.id,
						object: "alert_rule" as const,
						deleted: true as const,
						...Option.match(Option.fromUndefinedOr(deleted.txid), {
							onNone: () => undefined,
							onSome: (txid) => ({ txid }),
						}),
					}
				}),
			)
			.handle("test", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const rule = yield* toUpsertRequest(payload.rule)
					yield* requireRuleReadScopes(tenant.scopes, rule)
					const result = yield* alerts.testRule(
						tenant.orgId,
						tenant.userId,
						tenant.permissions,
						rule,
						payload.send_notification,
					)

					return {
						object: "alert_rule.test_result" as const,
						status: result.status,
						value: result.value,
						sample_count: result.sampleCount,
						threshold: result.threshold,
						threshold_upper: result.thresholdUpper,
						comparator: result.comparator,
						reason: result.reason,
					}
				}),
			)
			.handle("preview", ({ payload }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const rule = yield* toUpsertRequest(payload.rule)
					// Preview is otherwise an `alerts:read` endpoint, but replaying a
					// raw_query rule executes user-authored ClickHouse against the org's
					// warehouse — the capability creating one requires. API keys carry
					// root roles, so scope (not role) is what separates a read-only key
					// here; the role check inside previewRule covers the session path.
					if (
						payload.rule.signal_type === "raw_query" &&
						!scopeAllows(tenant.scopes, { family: "alerts", access: "write" })
					) {
						return yield* new AlertForbiddenError({
							message:
								'Previewing a raw SQL alert requires the "alerts:write" scope, because it executes your query against the warehouse.',
						})
					}
					yield* requireRuleReadScopes(tenant.scopes, rule)
					const preview = yield* alerts.previewRule(
						tenant.orgId,
						tenant.permissions,
						new AlertRulePreviewRequest({
							rule,
							startTime: decodeIsoDateTime(payload.start_time),
							endTime: decodeIsoDateTime(payload.end_time),
						}),
					)

					return toV2PreviewResult(preview)
				}),
			)
			.handle("checks", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const cursor = yield* decodeChecksCursor(query.cursor)
					const limit = query.limit ?? 20
					const { cursor: _cursor, limit: _limit, ...filters } = query
					const response = yield* readModels.listRuleChecks(tenant.orgId, params.id, {
						...toCamelKeys(filters),
						...Option.match(Option.fromUndefinedOr(cursor), {
							onNone: () => undefined,
							onSome: (cursor) => ({
								beforeTimestamp: cursor[0],
								beforeGroupKey: cursor[1],
							}),
						}),
						limit: Num.increment(limit),
						publicApi: true,
					})

					const hasMore = response.checks.length > limit
					const checks = hasMore ? response.checks.slice(0, limit) : response.checks
					const last = checks.at(-1)
					return {
						object: "list" as const,
						data: Arr.map(checks, toV2Check),
						has_more: hasMore,
						next_cursor: hasMore && last !== undefined ? encodeChecksCursor(last) : null,
					}
				}),
			)
			.handle("checksSummary", ({ params, query }) =>
				Effect.gen(function* () {
					const tenant = yield* CurrentTenant.Context
					const summary = yield* readModels.summarizeRuleChecks(tenant.orgId, params.id, {
						since: query.since,
						until: query.until,
						publicApi: true,
					})

					return {
						object: "alert_check.summary" as const,
						bucket_seconds: summary.bucketSeconds,
						top_group_keys: summary.topGroupKeys,
						totals: summary.totals,
						points: Arr.map(summary.points, (point) => ({
							...toSnakeKeys(point),
							bucket: timestamp(DateTime.formatIso(point.bucket)),
						})),
					}
				}),
			)
	}),
)
