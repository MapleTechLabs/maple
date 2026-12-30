import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertIncidents,
	OrgErasures,
	SmartAlertsSettings,
	SmartAlertsShadowDecisions,
	SmartAlertsShadowState,
	type SmartAlertsShadowDecisionRow,
} from "@maple/db/tables"
import { SmartAlertsShadowPersistenceError } from "@maple/domain/http"
import { SmartAlertsShadowDecisionKind, type SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import type { AlertDestinationId, OrgId, UserId } from "@maple/primitives"
import {
	Array as Arr,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Schema,
	Number as Num,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { AlertingClusterWake } from "@maple/backend-platform/cluster-wake"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { lockOrgAlertRules } from "@maple/backend-notifications/alert-persistence"
import {
	syncReportIncidents,
	syncSmartAlertRuleDestinationsLocked,
	UNSCORED_RESOLVE_DETAIL,
} from "./smart-alerts-incidents"

/** How long a stored decision is kept, counted from the minute it is about. */
export const SMART_ALERTS_SHADOW_RETENTION_MS = Duration.toMillis(Duration.days(30))
/** Without a report for this long, an org is no longer scored: its plan ended, not a worker restart. */
export const SMART_ALERTS_UNSCORED_AFTER_MS = Duration.toMillis(Duration.days(1))

export interface SmartAlertsShadowReportEvent {
	/** Start of the minute, epoch seconds. */
	readonly minute: number
	readonly decision: SmartAlertsShadowDecisionKind
	readonly service: string
	readonly reason: string
	/** What the worker measured; null from a worker that sends none. */
	readonly evidence?: SmartAlertsEvidence | null
}

/** One tick of the shadow worker for an org: where it got to and what it decided on the way. */
export interface SmartAlertsShadowReport {
	/** End of the last scored minute, epoch seconds. */
	readonly through: number
	readonly warmupMinutes: number
	readonly version: string
	readonly events: ReadonlyArray<SmartAlertsShadowReportEvent>
}

export interface SmartAlertsShadowStateSnapshot {
	readonly processedThroughMs: number
	readonly warmupMinutes: number
	readonly version: string
	readonly reportedAtMs: number
}

export type SmartAlertsShadowDecisionCounts = Readonly<Record<SmartAlertsShadowDecisionKind, number>>

export interface SmartAlertsShadowStatus {
	/** Null until the worker has reported for the org. */
	readonly state: SmartAlertsShadowStateSnapshot | null
	readonly counts: SmartAlertsShadowDecisionCounts
}

export interface SmartAlertsShadowDecision {
	readonly minuteMs: number
	readonly decision: SmartAlertsShadowDecisionKind
	readonly service: string
	readonly reason: string
	readonly evidence: SmartAlertsEvidence | null
	readonly version: string
	readonly recordedAtMs: number
	/** When it reached the org's destinations; null while unsent. */
	readonly notifiedAtMs: number | null
}

/** Where an org's Smart Alerts decisions are sent. */
export interface SmartAlertsSettingsSnapshot {
	/** A page and its updates. */
	readonly pageDestinationIds: ReadonlyArray<AlertDestinationId>
	/** A warning that does not page. */
	readonly warningDestinationIds: ReadonlyArray<AlertDestinationId>
	/** Null until the settings are saved. */
	readonly updatedAtMs: number | null
}

export type SmartAlertsSettingsInput = Pick<
	SmartAlertsSettingsSnapshot,
	"pageDestinationIds" | "warningDestinationIds"
>

/** A save named destinations the org does not have. */
export class SmartAlertsUnknownDestinationError extends Schema.TaggedError<SmartAlertsUnknownDestinationError>()(
	"@maple/backend/services/alerts/SmartAlertsUnknownDestinationError",
	{ destinationIds: Schema.Array(Schema.String) },
) {}

export interface SmartAlertsShadowServiceApi {
	/**
	 * Stores a report. A report sent twice stores its decisions once, and `stored` counts the new
	 * ones. Decisions past retention are dropped for the org in the same call. An org whose
	 * deletion has started stores nothing.
	 */
	readonly recordReport: (
		orgId: OrgId,
		report: SmartAlertsShadowReport,
	) => Effect.Effect<{ readonly stored: number }, SmartAlertsShadowPersistenceError>
	/**
	 * What reports do for a scored org, for those that no longer get any: closes their open
	 * incidents and drops their decisions past retention.
	 */
	readonly settleUnscored: Effect.Effect<
		{ readonly orgs: number; readonly closedFor: number },
		SmartAlertsShadowPersistenceError
	>
	readonly status: (
		orgId: OrgId,
	) => Effect.Effect<SmartAlertsShadowStatus, SmartAlertsShadowPersistenceError>
	/** Newest minute first; `limit`/`offset` are the caller's page, lookahead included. */
	readonly listDecisions: (
		orgId: OrgId,
		page: {
			readonly limit: number
			readonly offset: number
			readonly decision?: SmartAlertsShadowDecisionKind | undefined
			readonly service?: string | undefined
			readonly sinceMs?: number | undefined
			readonly untilMs?: number | undefined
		},
	) => Effect.Effect<ReadonlyArray<SmartAlertsShadowDecision>, SmartAlertsShadowPersistenceError>
	/** The saved destinations that still exist; an org that never saved has none. */
	readonly settings: (
		orgId: OrgId,
	) => Effect.Effect<SmartAlertsSettingsSnapshot, SmartAlertsShadowPersistenceError>
	/** The saved destinations a send can reach: those that still exist and are switched on. */
	readonly enabledSettings: (
		orgId: OrgId,
	) => Effect.Effect<SmartAlertsSettingsSnapshot, SmartAlertsShadowPersistenceError>
	/** Which of `orgIds` have a saved destination a send can reach, as `enabledSettings` reads it. */
	readonly notifiedOrgs: (
		orgIds: ReadonlyArray<OrgId>,
	) => Effect.Effect<ReadonlyArray<OrgId>, SmartAlertsShadowPersistenceError>
	/** Replaces both lists. Every id must be one of the org's destinations. */
	readonly saveSettings: (
		orgId: OrgId,
		userId: UserId,
		input: SmartAlertsSettingsInput,
	) => Effect.Effect<
		SmartAlertsSettingsSnapshot,
		SmartAlertsShadowPersistenceError | SmartAlertsUnknownDestinationError
	>
}

const makePersistenceError = makePersistenceErrorMapper(
	SmartAlertsShadowPersistenceError,
	"Smart Alerts shadow persistence failed",
)

const decodeDecision = Schema.decodeUnknownSync(SmartAlertsShadowDecisionKind)

/** Postgres text cannot hold NUL, and one such name must not fail every retry of its report. */
const storable = Str.replaceAll("\u0000", "")

/**
 * Neither can jsonb, nor an escaped lone surrogate, which a text column only ever sees as U+FFFD.
 * Text left empty drops its field, and an empty metric the evidence, never the decision.
 */
const storableJsonText = (text: string): Option.Option<string> =>
	Option.liftPredicate(
		Str.replace(
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
			"\uFFFD",
		)(storable(text)),
		Str.isNonEmpty,
	)

const storableEvidence = (evidence: SmartAlertsEvidence | null): SmartAlertsEvidence | null => {
	if (evidence === null) return null
	const { target, ...rest } = evidence
	return Option.match(storableJsonText(evidence.metric), {
		onNone: () => null,
		onSome: (metric) => ({
			...rest,
			metric,
			...Option.match(Option.flatMap(Option.fromUndefinedOr(target), storableJsonText), {
				onNone: () => undefined,
				onSome: (text) => ({ target: text }),
			}),
		}),
	})
}

/** The oldest minute still kept. Reads apply it too: an org that stopped reporting is pruned hourly. */
const oldestKeptMinute = Effect.map(Clock.currentTimeMillis, (now) =>
	Num.subtract(now, SMART_ALERTS_SHADOW_RETENTION_MS),
)

const toDecision = (row: SmartAlertsShadowDecisionRow): SmartAlertsShadowDecision => ({
	minuteMs: row.minute,
	decision: decodeDecision(row.decision),
	service: row.service,
	reason: row.reason,
	evidence: row.evidenceJson,
	version: row.version,
	recordedAtMs: row.recordedAt,
	notifiedAtMs: row.notifiedAt,
})

export class SmartAlertsShadowService extends Context.Service<
	SmartAlertsShadowService,
	SmartAlertsShadowServiceApi
>()("@maple/backend/services/alerts/SmartAlertsShadowService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "SmartAlertsShadowService", makePersistenceError)

		const wakeDestinations = (orgId: OrgId, destinationIds: ReadonlyArray<AlertDestinationId>) =>
			Effect.gen(function* () {
				const alertingWake = yield* Effect.serviceOption(AlertingClusterWake)
				if (Option.isNone(alertingWake)) return
				yield* Effect.forEach(
					destinationIds,
					(destinationId) =>
						alertingWake.value
							.trigger({ _tag: "AlertDeliveryDestination", orgId, destinationId })
							.pipe(
								Effect.ignore({
									log: "Warn",
									message:
										"Failed to wake AlertDeliveryDestinationEntity after Maple AI auto-resolve",
								}),
							),
					{ concurrency: 4, discard: true },
				)
			})

		const recordReport = Effect.fn("SmartAlertsShadowService.recordReport")(function* (
			orgId: OrgId,
			report: SmartAlertsShadowReport,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.smart_alerts.events": report.events.length })
			const now = yield* Clock.currentTimeMillis
			// Decisions first: a failure here leaves the state where it was, and the report is retried.
			const inserted = Arr.isReadonlyArrayNonEmpty(report.events)
				? yield* dbExecute((db) =>
						db.run(
							PG.insertInto(SmartAlertsShadowDecisions)
								.values(
									Arr.map(report.events, (event) => ({
										orgId,
										minute: Num.multiply(event.minute, 1000),
										decision: event.decision,
										service: storable(event.service),
										reason: storable(event.reason),
										evidenceJson: storableEvidence(event.evidence ?? null),
										version: report.version,
										recordedAt: now,
										notifiedAt: null,
										notifyClaimedAt: null,
									})),
								)
								.onConflictDoNothing()
								.returning("minute"),
						),
					)
				: []
			const state = {
				processedThrough: Num.multiply(report.through, 1000),
				warmupMinutes: report.warmupMinutes,
				version: report.version,
				reportedAt: now,
			}
			yield* dbExecute((db) =>
				db.run(
					PG.insertInto(SmartAlertsShadowState)
						.values({ orgId, ...state })
						.onConflictDoUpdate({ target: ["orgId"], set: () => state }),
				),
			)
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(SmartAlertsShadowDecisions).where(($) => [
						$.orgId.eq(orgId),
						$.minute.lt(Num.subtract(now, SMART_ALERTS_SHADOW_RETENTION_MS)),
					]),
				),
			)
			// A deletion queues its erasures before its purge. Checked after the writes, so a report
			// that lands behind the purge always sees them and takes its own rows back out.
			const erasures = yield* dbExecute((db) =>
				db.run(
					PG.from(OrgErasures)
						.select(($) => ({ id: $.id }))
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			)
			if (Arr.isReadonlyArrayNonEmpty(erasures)) {
				yield* dbExecute((db) =>
					db.run(PG.deleteFrom(SmartAlertsShadowDecisions).where(($) => [$.orgId.eq(orgId)])),
				)
				yield* dbExecute((db) =>
					db.run(PG.deleteFrom(SmartAlertsShadowState).where(($) => [$.orgId.eq(orgId)])),
				)
				return { stored: 0 }
			}
			const resolvedDestinations = yield* dbExecute((db) =>
				syncReportIncidents(db, orgId, report.through, report.events, now),
			)
			const alertingWake = yield* Effect.serviceOption(AlertingClusterWake)
			if (Option.isSome(alertingWake) && inserted.length > 0) {
				yield* alertingWake.value.trigger({ _tag: "SmartAlertsNotify", orgId }).pipe(
					Effect.ignore({
						log: "Warn",
						message: "Failed to wake SmartAlertsDeliveryEntity after storing shadow decisions",
					}),
				)
			}
			yield* wakeDestinations(orgId, resolvedDestinations)
			return { stored: inserted.length }
		})

		const settleUnscored = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const states = yield* dbExecute((db) =>
				db.run(
					PG.from(SmartAlertsShadowState)
						.select("orgId")
						.where(($) => [$.reportedAt.lt(Num.subtract(now, SMART_ALERTS_UNSCORED_AFTER_MS))]),
				),
			)
			const orgIds = Arr.map(states, (state) => state.orgId)
			if (!Arr.isReadonlyArrayNonEmpty(orgIds)) return { orgs: 0, closedFor: 0 }
			yield* dbExecute((db) =>
				db.run(
					PG.deleteFrom(SmartAlertsShadowDecisions).where(($) => [
						$.orgId.in_(...orgIds),
						$.minute.lt(Num.subtract(now, SMART_ALERTS_SHADOW_RETENTION_MS)),
					]),
				),
			)
			const open = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertIncidents)
						.select("orgId")
						.where(($) => [
							$.orgId.in_(...orgIds),
							$.signalType.eq("smart_alert"),
							$.status.eq("open"),
							$.flowId.isNull(),
						]),
				),
			)
			const openOrgs = Arr.dedupe(Arr.map(open, (incident) => incident.orgId))
			yield* Effect.forEach(
				openOrgs,
				(orgId) =>
					dbExecute((db) =>
						syncReportIncidents(
							db,
							orgId,
							Num.divideUnsafe(now, 1000),
							[],
							now,
							UNSCORED_RESOLVE_DETAIL,
						),
					).pipe(Effect.flatMap((destinationIds) => wakeDestinations(orgId, destinationIds))),
				{ discard: true },
			)
			return { orgs: orgIds.length, closedFor: openOrgs.length }
		}).pipe(Effect.withSpan("SmartAlertsShadowService.settleUnscored"))

		const status = Effect.fn("SmartAlertsShadowService.status")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const oldest = yield* oldestKeptMinute
			// Counts before state: a first report landing in between reads as progress with counts a
			// moment behind, never as `waiting` with decisions.
			const [counted] = yield* dbExecute((db) =>
				db.run(
					PG.from(SmartAlertsShadowDecisions)
						.select(($) => ({
							page: PG.countIf($.decision.eq("page")),
							update: PG.countIf($.decision.eq("update")),
							warn: PG.countIf($.decision.eq("warn")),
							held: PG.countIf($.decision.eq("held")),
							database_review: PG.countIf($.decision.eq("database_review")),
							recurrence_review: PG.countIf($.decision.eq("recurrence_review")),
							diagnostic: PG.countIf($.decision.eq("diagnostic")),
						}))
						.where(($) => [$.orgId.eq(orgId), $.minute.gte(oldest)]),
				),
			)
			const states = yield* dbExecute((db) =>
				db.run(
					PG.from(SmartAlertsShadowState)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			)
			const row = states[0]
			return {
				state:
					row === undefined
						? null
						: {
								processedThroughMs: row.processedThrough,
								warmupMinutes: row.warmupMinutes,
								version: row.version,
								reportedAtMs: row.reportedAt,
							},
				counts: {
					page: Number(counted?.page ?? 0),
					update: Number(counted?.update ?? 0),
					warn: Number(counted?.warn ?? 0),
					held: Number(counted?.held ?? 0),
					database_review: Number(counted?.database_review ?? 0),
					recurrence_review: Number(counted?.recurrence_review ?? 0),
					diagnostic: Number(counted?.diagnostic ?? 0),
				},
			} satisfies SmartAlertsShadowStatus
		})

		const listDecisions = Effect.fn("SmartAlertsShadowService.listDecisions")(function* (
			orgId: OrgId,
			page: {
				readonly limit: number
				readonly offset: number
				readonly decision?: SmartAlertsShadowDecisionKind | undefined
				readonly service?: string | undefined
				readonly sinceMs?: number | undefined
				readonly untilMs?: number | undefined
			},
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const oldest = yield* oldestKeptMinute
			const decision = Option.fromUndefinedOr(page.decision)
			const service = Option.fromUndefinedOr(page.service)
			const sinceMs = Option.fromUndefinedOr(page.sinceMs)
			const untilMs = Option.fromUndefinedOr(page.untilMs)
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(SmartAlertsShadowDecisions)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.minute.gte(oldest),
							Option.getOrUndefined(Option.map(decision, (kind) => $.decision.eq(kind))),
							Option.getOrUndefined(Option.map(service, (name) => $.service.eq(name))),
							Option.getOrUndefined(Option.map(sinceMs, (ms) => $.minute.gte(ms))),
							Option.getOrUndefined(Option.map(untilMs, (ms) => $.minute.lte(ms))),
						])
						.orderBy(
							["minute", "desc"],
							["decision", "asc"],
							["service", "asc"],
							["reason", "asc"],
						)
						.limit(page.limit)
						.offset(page.offset),
				),
			)
			return Arr.map(rows, toDecision)
		})

		/** Which of `ids` are destinations of the org; disabled ones too unless `enabledOnly`. */
		const existingDestinations = (
			orgId: OrgId,
			ids: ReadonlyArray<AlertDestinationId>,
			enabledOnly = false,
		) =>
			Arr.isReadonlyArrayNonEmpty(ids)
				? dbExecute((db) =>
						db.run(
							PG.from(AlertDestinations)
								.select("id")
								.where(($) => [
									$.orgId.eq(orgId),
									$.id.in_(...ids),
									enabledOnly ? $.enabled.eq(true) : undefined,
								]),
						),
					).pipe(Effect.map((rows) => new Set(Arr.map(rows, (row) => row.id))))
				: Effect.succeed(new Set<AlertDestinationId>())

		const readSettings = (orgId: OrgId, enabledOnly: boolean) =>
			Effect.gen(function* () {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(SmartAlertsSettings)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)
				const row = rows[0]
				if (row === undefined)
					return {
						pageDestinationIds: [],
						warningDestinationIds: [],
						updatedAtMs: null,
					} satisfies SmartAlertsSettingsSnapshot
				// A destination deleted since the save is dropped here, so nothing reads or sends to it.
				const existing = yield* existingDestinations(
					orgId,
					Arr.dedupe([...row.pageDestinationIdsJson, ...row.warningDestinationIdsJson]),
					enabledOnly,
				)
				return {
					pageDestinationIds: Arr.filter(row.pageDestinationIdsJson, (id) => existing.has(id)),
					warningDestinationIds: Arr.filter(row.warningDestinationIdsJson, (id) =>
						existing.has(id),
					),
					updatedAtMs: row.updatedAt,
				} satisfies SmartAlertsSettingsSnapshot
			})

		const settings = Effect.fn("SmartAlertsShadowService.settings")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			return yield* readSettings(orgId, false)
		})

		const enabledSettings = Effect.fn("SmartAlertsShadowService.enabledSettings")(function* (
			orgId: OrgId,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			return yield* readSettings(orgId, true)
		})

		const notifiedOrgs = Effect.fn("SmartAlertsShadowService.notifiedOrgs")(function* (
			orgIds: ReadonlyArray<OrgId>,
		) {
			yield* Effect.annotateCurrentSpan("maple.smart_alerts.organizations", orgIds.length)
			if (!Arr.isReadonlyArrayNonEmpty(orgIds)) return []
			const saved = yield* dbExecute((db) =>
				db.run(
					PG.from(SmartAlertsSettings)
						.select("orgId", "pageDestinationIdsJson", "warningDestinationIdsJson")
						.where(($) => [$.orgId.in_(...orgIds)]),
				),
			)
			const asked = Arr.dedupe(
				Arr.flatMap(saved, (row) => [
					...row.pageDestinationIdsJson,
					...row.warningDestinationIdsJson,
				]),
			)
			if (!Arr.isReadonlyArrayNonEmpty(asked)) return []
			const reachable = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select("orgId")
						.where(($) => [$.orgId.in_(...orgIds), $.id.in_(...asked), $.enabled.eq(true)]),
				),
			)
			return Arr.dedupe(Arr.map(reachable, (row) => row.orgId))
		})

		const saveSettings = Effect.fn("SmartAlertsShadowService.saveSettings")(function* (
			orgId: OrgId,
			userId: UserId,
			input: SmartAlertsSettingsInput,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const pageDestinationIds = Arr.dedupe(input.pageDestinationIds)
			const warningDestinationIds = Arr.dedupe(input.warningDestinationIds)
			const asked = Arr.dedupe([...pageDestinationIds, ...warningDestinationIds])
			const existing = yield* existingDestinations(orgId, asked)
			const unknown = Arr.filter(asked, (id) => !existing.has(id))
			if (Arr.isReadonlyArrayNonEmpty(unknown))
				return yield* new SmartAlertsUnknownDestinationError({ destinationIds: unknown })
			const now = yield* Clock.currentTimeMillis
			const saved = {
				pageDestinationIdsJson: pageDestinationIds,
				warningDestinationIdsJson: warningDestinationIds,
				updatedAt: now,
				updatedBy: userId,
			}
			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockOrgAlertRules(db, orgId)
						yield* db.run(
							PG.insertInto(SmartAlertsSettings)
								.values({ orgId, ...saved })
								.onConflictDoUpdate({ target: ["orgId"], set: () => saved }),
						)
						yield* syncSmartAlertRuleDestinationsLocked(db, orgId, userId, now, {
							pageDestinationIds,
							warningDestinationIds,
						})
					}),
				),
			)
			return {
				pageDestinationIds,
				warningDestinationIds,
				updatedAtMs: now,
			} satisfies SmartAlertsSettingsSnapshot
		})

		return {
			recordReport,
			settleUnscored,
			status,
			listDecisions,
			settings,
			enabledSettings,
			notifiedOrgs,
			saveSettings,
		} satisfies SmartAlertsShadowServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
