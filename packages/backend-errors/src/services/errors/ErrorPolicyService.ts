// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import {
	AlertDestinationId,
	ErrorNotificationEnvironmentRoute,
	ErrorNotificationPolicyDocument,
	type ErrorNotificationPolicyUpsertRequest,
	ErrorForbiddenError,
	ErrorNotificationUnknownDestinationError,
	ErrorPersistenceError,
	ErrorValidationError,
	EscalationDestinationOutcome,
	EscalationPolicyEvaluationDocument,
	type EscalationPolicyEvaluationRequest,
	EscalationSkipReason,
	IssueEscalationAttemptDocument,
	IssueEscalationAttemptsResponse,
	IssueEscalationPolicyDocument,
	IssueEscalationPolicyRule,
	type IssueEscalationPolicyUpsertRequest,
	type ErrorIssueId,
	type OrgId,
	type UserId,
	UserId as UserIdSchema,
} from "@maple/domain/http"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	ERROR_NOTIFICATION_POLICY_DEFAULTS,
	ErrorNotificationPolicies,
	type ErrorNotificationPolicyRow,
	IssueEscalationPolicies,
	type IssueEscalationPolicyRow,
	IssueEscalations,
	type IssueEscalationRow,
} from "@maple/db/tables"
import {
	DateTime,
	Array as Arr,
	Clock,
	Context,
	Effect,
	HashSet,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import * as Policy from "@maple/domain/policy"
import { evaluateEscalationPolicy as evaluateRoutingPolicy } from "@maple/backend-notifications/escalation-policy"
import { makeErrorDatabaseExecute } from "./error-persistence"
import { normalizeEnvironmentRoutes, normalizeScopePatterns } from "./error-notification-routing"

const decodeAlertDestinationId = Schema.decodeUnknownOption(AlertDestinationId)
const decodeStoredJsonArray = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))
const decodeStoredEnvironmentRoute = Schema.decodeUnknownOption(
	Schema.Struct({
		environments: Schema.Array(Schema.String),
		destinationIds: Schema.Array(Schema.Unknown),
	}),
)
const decodeEscalationRules = Schema.decodeUnknownOption(Schema.Array(IssueEscalationPolicyRule))
const decodeEscalationDeliveries = Schema.decodeUnknownOption(Schema.Array(EscalationDestinationOutcome))
const decodeEscalationSkipReason = Schema.decodeUnknownOption(EscalationSkipReason)
const decodeNotificationUpdatedAt = Schema.decodeUnknownSync(ErrorNotificationPolicyDocument.fields.updatedAt)
const decodeEscalationUpdatedAt = Schema.decodeUnknownSync(IssueEscalationPolicyDocument.fields.updatedAt)
const decodeEscalationAttemptCreatedAt = Schema.decodeUnknownSync(
	IssueEscalationAttemptDocument.fields.createdAt,
)
const decodeEscalationAttemptProcessedAt = Schema.decodeUnknownSync(
	IssueEscalationAttemptDocument.fields.processedAt,
)

export interface ErrorPolicyPublicApi {
	readonly getNotificationPolicy: (
		orgId: OrgId,
	) => Effect.Effect<ErrorNotificationPolicyDocument, ErrorPersistenceError>
	/**
	 * Roles live on the service, not the route: the same mutation is reachable
	 * from the v1 route, the MCP tool and the chat apply path.
	 */
	readonly upsertNotificationPolicy: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: ErrorNotificationPolicyUpsertRequest,
	) => Effect.Effect<
		ErrorNotificationPolicyDocument,
		ErrorForbiddenError | ErrorPersistenceError | ErrorNotificationUnknownDestinationError
	>
	readonly getEscalationPolicy: (
		orgId: OrgId,
	) => Effect.Effect<IssueEscalationPolicyDocument, ErrorPersistenceError>
	readonly upsertEscalationPolicy: (
		orgId: OrgId,
		userId: UserId,
		request: IssueEscalationPolicyUpsertRequest,
	) => Effect.Effect<IssueEscalationPolicyDocument, ErrorPersistenceError | ErrorValidationError>
	readonly evaluateEscalationPolicy: (
		orgId: OrgId,
		request: EscalationPolicyEvaluationRequest,
	) => Effect.Effect<EscalationPolicyEvaluationDocument, ErrorPersistenceError>
	readonly listIssueEscalations: (
		orgId: OrgId,
		issueId: ErrorIssueId,
	) => Effect.Effect<IssueEscalationAttemptsResponse, ErrorPersistenceError>
	readonly listRecentEscalations: (
		orgId: OrgId,
		limit?: number,
	) => Effect.Effect<IssueEscalationAttemptsResponse, ErrorPersistenceError>
}

/** Policy persistence shared with ErrorsService's notification and tick paths. */
export interface ErrorPolicyServiceApi extends ErrorPolicyPublicApi {
	readonly defaultNotificationPolicy: (orgId: OrgId, timestamp: number) => ErrorNotificationPolicyRow
	readonly parseNotificationDestinationIds: (raw: unknown) => ReadonlyArray<AlertDestinationId>
	readonly parseNotificationEnvironmentRoutes: (
		raw: unknown,
	) => ReadonlyArray<ErrorNotificationEnvironmentRoute>
	readonly parseNotificationScopePatterns: (raw: unknown) => ReadonlyArray<string>
	readonly loadNotificationPolicyRow: (
		orgId: OrgId,
	) => Effect.Effect<ErrorNotificationPolicyRow | null, ErrorPersistenceError>
}

/** The stored policy with the request's fields applied; an omitted field keeps its value. */
const mergeNotificationPolicy = (
	base: ErrorNotificationPolicyRow,
	request: ErrorNotificationPolicyUpsertRequest,
	userId: UserId,
	timestamp: number,
): ErrorNotificationPolicyRow => ({
	orgId: base.orgId,
	enabled: request.enabled ?? base.enabled,
	destinationIdsJson:
		request.destinationIds !== undefined ? Arr.dedupe(request.destinationIds) : base.destinationIdsJson,
	environmentRoutesJson:
		request.environmentRoutes !== undefined
			? normalizeEnvironmentRoutes(request.environmentRoutes)
			: base.environmentRoutesJson,
	environmentsJson:
		request.environments !== undefined
			? normalizeScopePatterns(request.environments)
			: base.environmentsJson,
	excludeEnvironmentsJson:
		request.excludeEnvironments !== undefined
			? normalizeScopePatterns(request.excludeEnvironments)
			: base.excludeEnvironmentsJson,
	serviceNamesJson:
		request.serviceNames !== undefined
			? normalizeScopePatterns(request.serviceNames)
			: base.serviceNamesJson,
	excludeServiceNamesJson:
		request.excludeServiceNames !== undefined
			? normalizeScopePatterns(request.excludeServiceNames)
			: base.excludeServiceNamesJson,
	notifyOnFirstSeen: request.notifyOnFirstSeen ?? base.notifyOnFirstSeen,
	notifyOnRegression: request.notifyOnRegression ?? base.notifyOnRegression,
	notifyOnResolve: request.notifyOnResolve ?? base.notifyOnResolve,
	notifyOnTransitionInReview: request.notifyOnTransitionInReview ?? base.notifyOnTransitionInReview,
	notifyOnTransitionDone: request.notifyOnTransitionDone ?? base.notifyOnTransitionDone,
	notifyOnClaim: request.notifyOnClaim ?? base.notifyOnClaim,
	minOccurrenceCount: request.minOccurrenceCount ?? base.minOccurrenceCount,
	severity: request.severity ?? base.severity,
	updatedAt: timestamp,
	updatedBy: userId,
})

const decodeUserIdSync = Schema.decodeUnknownSync(UserIdSchema)

const parseNotificationDestinationIds: ErrorPolicyServiceApi["parseNotificationDestinationIds"] = (raw) =>
	// Per entry: one unreadable id must not hide the valid destinations next to it.
	Option.match(decodeStoredJsonArray(raw), {
		onNone: () => [],
		onSome: (parsed) => Arr.getSomes(Arr.map(parsed, (value) => decodeAlertDestinationId(value))),
	})

const parseNotificationEnvironmentRoutes: ErrorPolicyServiceApi["parseNotificationEnvironmentRoutes"] = (
	raw,
) =>
	Option.match(decodeStoredJsonArray(raw), {
		onNone: () => [],
		onSome: (parsed) =>
			Arr.flatMap(parsed, (entry) =>
				Option.match(decodeStoredEnvironmentRoute(entry), {
					onNone: () => [],
					onSome: (route) => {
						const environments = Arr.filter(
							Arr.map(route.environments, (env) => Str.trim(env)),
							(env) => env.length > 0,
						)
						if (environments.length === 0) return []
						const destinationIds = Arr.getSomes(
							Arr.map(route.destinationIds, (value) => decodeAlertDestinationId(value)),
						)
						return [
							new ErrorNotificationEnvironmentRoute({
								environments,
								destinationIds: Arr.dedupe(destinationIds),
							}),
						]
					},
				}),
			),
	})

const parseNotificationScopePatterns: ErrorPolicyServiceApi["parseNotificationScopePatterns"] = (raw) =>
	Option.match(decodeStoredJsonArray(raw), {
		onNone: () => [],
		onSome: (parsed) => normalizeScopePatterns(Arr.filter(parsed, Schema.is(Schema.String))),
	})

/** Where a stored policy sends its notifications, and what it leaves out. */
export const notificationPolicyRouting = (policy: ErrorNotificationPolicyRow) => ({
	destinationIds: parseNotificationDestinationIds(policy.destinationIdsJson),
	environmentRoutes: parseNotificationEnvironmentRoutes(policy.environmentRoutesJson),
	scope: {
		environments: parseNotificationScopePatterns(policy.environmentsJson),
		excludeEnvironments: parseNotificationScopePatterns(policy.excludeEnvironmentsJson),
		serviceNames: parseNotificationScopePatterns(policy.serviceNamesJson),
		excludeServiceNames: parseNotificationScopePatterns(policy.excludeServiceNamesJson),
	},
})

const make: Effect.Effect<ErrorPolicyServiceApi, never, Database> = Effect.gen(function* () {
	const database = yield* Database
	const dbExecute = makeErrorDatabaseExecute(database, "ErrorPolicyService")

	// The column defaults: an org with no row behaves exactly like one that just got one. Enabled
	// but routed nowhere, so the empty `destinationIdsJson` (not `enabled`) holds delivery back.
	const defaultNotificationPolicy: ErrorPolicyServiceApi["defaultNotificationPolicy"] = (
		orgId,
		timestamp,
	) => ({
		orgId,
		...ERROR_NOTIFICATION_POLICY_DEFAULTS,
		updatedAt: timestamp,
		updatedBy: "system",
	})

	const notificationRowToDocument = (row: ErrorNotificationPolicyRow) =>
		new ErrorNotificationPolicyDocument({
			enabled: row.enabled,
			destinationIds: parseNotificationDestinationIds(row.destinationIdsJson),
			environmentRoutes: parseNotificationEnvironmentRoutes(row.environmentRoutesJson),
			environments: parseNotificationScopePatterns(row.environmentsJson),
			excludeEnvironments: parseNotificationScopePatterns(row.excludeEnvironmentsJson),
			serviceNames: parseNotificationScopePatterns(row.serviceNamesJson),
			excludeServiceNames: parseNotificationScopePatterns(row.excludeServiceNamesJson),
			notifyOnFirstSeen: row.notifyOnFirstSeen,
			notifyOnRegression: row.notifyOnRegression,
			notifyOnResolve: row.notifyOnResolve,
			notifyOnTransitionInReview: row.notifyOnTransitionInReview,
			notifyOnTransitionDone: row.notifyOnTransitionDone,
			notifyOnClaim: row.notifyOnClaim,
			minOccurrenceCount: row.minOccurrenceCount,
			severity: row.severity,
			updatedAt: decodeNotificationUpdatedAt(DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt))),
			updatedBy: decodeUserIdSync(row.updatedBy),
		})

	const loadNotificationPolicyRow: ErrorPolicyServiceApi["loadNotificationPolicyRow"] = Effect.fn(
		"ErrorPolicyService.loadPolicyRow",
	)(function* (orgId) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ErrorNotificationPolicies)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		return rows[0] ?? null
	})

	const getNotificationPolicy: ErrorPolicyServiceApi["getNotificationPolicy"] = Effect.fn(
		"ErrorPolicyService.getNotificationPolicy",
	)(function* (orgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const row = yield* loadNotificationPolicyRow(orgId)
		const nowMs = yield* Clock.currentTimeMillis
		return notificationRowToDocument(row ?? defaultNotificationPolicy(orgId, nowMs))
	})

	const upsertNotificationPolicy: ErrorPolicyServiceApi["upsertNotificationPolicy"] = Effect.fn(
		"ErrorPolicyService.upsertNotificationPolicy",
	)(function* (orgId, userId, permissions, request) {
		yield* Effect.annotateCurrentSpan({ orgId })
		yield* Policy.check(
			permissions,
			"error_policy:manage",
			(denial) =>
				new ErrorForbiddenError({
					message: denial.message,
				}),
		)
		const timestamp = yield* Clock.currentTimeMillis
		const requested = Arr.dedupe([
			...(request.destinationIds ?? []),
			...Arr.flatMap(request.environmentRoutes ?? [], (route) => route.destinationIds),
		])

		// One transaction under the per-org lock destination deletes also take: a concurrent
		// write cannot drop this one's fields, and a validated destination cannot vanish mid-write.
		const merged = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}))`)
					const [first, ...rest] = requested
					if (first !== undefined) {
						const owned = yield* db.run(
							PG.from(AlertDestinations)
								.select("id")
								.where(($) => [$.orgId.eq(orgId), $.id.in_(first, ...rest)]),
						)
						const ownedIds = HashSet.fromIterable(Arr.map(owned, (row) => row.id))
						const unknown = Arr.filter(requested, (id) => !HashSet.has(ownedIds, id))
						if (unknown.length > 0) {
							return yield* new ErrorNotificationUnknownDestinationError({
								message: `Unknown alert destination${unknown.length === 1 ? "" : "s"} for this org: ${Arr.join(unknown, ", ")}`,
								destinationIds: unknown,
							})
						}
					}
					const rows = yield* db.run(
						PG.from(ErrorNotificationPolicies)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					)
					const base = rows[0] ?? defaultNotificationPolicy(orgId, timestamp)
					const next = mergeNotificationPolicy(base, request, userId, timestamp)
					const { orgId: _orgId, ...set } = next
					yield* db.run(
						PG.insertInto(ErrorNotificationPolicies)
							.values(next)
							.onConflictDoUpdate({ target: ["orgId"], set }),
					)
					return next
				}),
			),
		)

		return notificationRowToDocument(merged)
	})

	const escalationRowToDocument = (row: IssueEscalationPolicyRow | null) =>
		new IssueEscalationPolicyDocument({
			enabled: row?.enabled ?? false,
			rules: row == null ? [] : Option.getOrElse(decodeEscalationRules(row.rulesJson), () => []),
			updatedAt:
				row == null
					? null
					: decodeEscalationUpdatedAt(DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt))),
			updatedBy: row == null || row.updatedBy === "system" ? null : decodeUserIdSync(row.updatedBy),
		})

	const loadEscalationPolicyRow = Effect.fn("ErrorPolicyService.loadEscalationPolicyRow")(function* (
		orgId: OrgId,
	) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(IssueEscalationPolicies)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		return rows[0] ?? null
	})

	const getEscalationPolicy: ErrorPolicyServiceApi["getEscalationPolicy"] = Effect.fn(
		"ErrorPolicyService.getEscalationPolicy",
	)(function* (orgId) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const row = yield* loadEscalationPolicyRow(orgId)
		return escalationRowToDocument(row)
	})

	const upsertEscalationPolicy: ErrorPolicyServiceApi["upsertEscalationPolicy"] = Effect.fn(
		"ErrorPolicyService.upsertEscalationPolicy",
	)(function* (orgId, userId, request) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const timestamp = yield* Clock.currentTimeMillis

		if (request.rules !== undefined) {
			const rules = request.rules
			const duplicate = Arr.findFirst(rules, (rule, index) =>
				Arr.some(Arr.take(rules, index), (other) => other.severity === rule.severity),
			)
			if (Option.isSome(duplicate)) {
				return yield* new ErrorValidationError({
					message: "Escalation policy has duplicate severity rules",
					details: [duplicate.value.severity],
				})
			}
		}

		// One transaction under the per-org lock destination deletes also take: a concurrent
		// write cannot drop this one's fields, and a validated destination cannot vanish mid-write.
		const merged = yield* dbExecute((db) =>
			db.transaction(
				Effect.gen(function* () {
					yield* db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}))`)

					if (request.rules !== undefined) {
						// Reject destination IDs that don't belong to this org at write time.
						// Dispatch re-filters by org anyway (no cross-org leak), but a typo'd
						// or foreign ID would otherwise only surface much later as a silently
						// "skipped" escalation with reason no_enabled_destinations.
						const referencedIds = Arr.dedupe(
							Arr.flatMap(request.rules, (rule) => rule.destinationIds),
						)
						const [firstReferenced, ...restReferenced] = referencedIds
						if (firstReferenced !== undefined) {
							const ownedRows = yield* db.run(
								PG.from(AlertDestinations)
									.select("id")
									.where(($) => [
										$.orgId.eq(orgId),
										$.id.in_(firstReferenced, ...restReferenced),
									]),
							)
							const owned = HashSet.fromIterable(Arr.map(ownedRows, (row) => row.id))
							const unknown = Arr.filter(referencedIds, (id) => !HashSet.has(owned, id))
							if (unknown.length > 0) {
								return yield* new ErrorValidationError({
									message: "Escalation policy references unknown destinations",
									details: unknown,
								})
							}
						}
					}

					const existingRows = yield* db.run(
						PG.from(IssueEscalationPolicies)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					)
					const existing = existingRows[0] ?? null

					const next: IssueEscalationPolicyRow = {
						orgId,
						enabled:
							request.enabled !== undefined ? request.enabled : (existing?.enabled ?? false),
						rulesJson: request.rules !== undefined ? request.rules : (existing?.rulesJson ?? []),
						updatedAt: timestamp,
						updatedBy: userId,
					}

					yield* db.run(
						PG.insertInto(IssueEscalationPolicies)
							.values(next)
							.onConflictDoUpdate({
								target: ["orgId"],
								set: {
									enabled: next.enabled,
									rulesJson: next.rulesJson,
									updatedAt: next.updatedAt,
									updatedBy: next.updatedBy,
								},
							}),
					)

					return next
				}),
			),
		)

		return escalationRowToDocument(merged)
	})

	const escalationAttemptDocument = (row: IssueEscalationRow) =>
		new IssueEscalationAttemptDocument({
			id: row.id,
			issueId: row.issueId,
			investigationId: row.investigationId,
			severity: row.severity,
			source: row.source,
			reason: row.reason,
			status: row.status,
			attempts: row.attempts,
			skipReason:
				row.status === "skipped" ? Option.getOrNull(decodeEscalationSkipReason(row.error)) : null,
			deliveries: Option.getOrElse(decodeEscalationDeliveries(row.deliveryResultsJson), () => []),
			createdAt: decodeEscalationAttemptCreatedAt(
				DateTime.formatIso(DateTime.makeUnsafe(row.createdAt)),
			),
			processedAt:
				row.processedAt == null
					? null
					: decodeEscalationAttemptProcessedAt(
							DateTime.formatIso(DateTime.makeUnsafe(row.processedAt)),
						),
		})

	const evaluatePolicy: ErrorPolicyServiceApi["evaluateEscalationPolicy"] = Effect.fn(
		"ErrorPolicyService.evaluateEscalationPolicy",
	)(function* (orgId, request) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const policy = yield* loadEscalationPolicyRow(orgId)
		const rules =
			policy == null ? [] : Option.getOrElse(decodeEscalationRules(policy.rulesJson), () => [])
		const [firstReferenced, ...restReferenced] = Arr.dedupe(
			Arr.flatMap(rules, (rule) => rule.destinationIds),
		)
		const enabledRows =
			firstReferenced === undefined
				? []
				: yield* dbExecute((db) =>
						db.run(
							PG.from(AlertDestinations)
								.select("id")
								.where(($) => [
									$.orgId.eq(orgId),
									$.enabled.eq(true),
									$.id.in_(firstReferenced, ...restReferenced),
								]),
						),
					)
		const decision = evaluateRoutingPolicy({
			enabled: policy?.enabled ?? false,
			rules,
			severity: request.severity,
			source: request.source,
			...(!(request.confidence === undefined) ? { confidence: request.confidence } : undefined),
			enabledDestinationIds: new Set(Arr.map(enabledRows, (row) => row.id)),
		})
		return new EscalationPolicyEvaluationDocument({
			outcome: decision.outcome,
			destinationIds: [...decision.destinationIds],
			skipReason: decision.skipReason,
		})
	})

	const listIssueEscalations: ErrorPolicyServiceApi["listIssueEscalations"] = Effect.fn(
		"ErrorPolicyService.listIssueEscalations",
	)(function* (orgId, issueId) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.issue.id": issueId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(IssueEscalations)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.issueId.eq(issueId)])
					.orderBy(["createdAt", "desc"]),
			),
		)
		return new IssueEscalationAttemptsResponse({ attempts: Arr.map(rows, escalationAttemptDocument) })
	})

	const listRecentEscalations: ErrorPolicyServiceApi["listRecentEscalations"] = Effect.fn(
		"ErrorPolicyService.listRecentEscalations",
	)(function* (orgId, limit) {
		yield* Effect.annotateCurrentSpan({ orgId })
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(IssueEscalations)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.orderBy(["createdAt", "desc"])
					.limit(limit ?? 25),
			),
		)
		return new IssueEscalationAttemptsResponse({ attempts: Arr.map(rows, escalationAttemptDocument) })
	})

	return {
		getNotificationPolicy,
		upsertNotificationPolicy,
		getEscalationPolicy,
		upsertEscalationPolicy,
		evaluateEscalationPolicy: evaluatePolicy,
		listIssueEscalations,
		listRecentEscalations,
		defaultNotificationPolicy,
		parseNotificationDestinationIds,
		parseNotificationEnvironmentRoutes,
		parseNotificationScopePatterns,
		loadNotificationPolicyRow,
	} satisfies ErrorPolicyServiceApi
})

export class ErrorPolicyService extends Context.Service<ErrorPolicyService, ErrorPolicyServiceApi>()(
	"@maple/backend/services/errors/ErrorPolicyService",
	{ make },
) {
	static readonly layer = Layer.effect(this, this.make)
}
