// BOUNDARY: This module owns unparsed external values and narrows them before domain use.
import { ownBillingCustomer } from "@maple/backend-core/billing/billing-customer"
import { isBeingDeleted } from "@maple/backend-core/billing/billing-link-rows"
import { randomBytes, randomUUID } from "node:crypto"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { UptimeMonitorStates, UptimeMonitors, OrgBillingLinks } from "@maple/db/tables"
import {
	UptimeMonitorLimitReachedError,
	UptimeMonitorNotFoundError,
	UptimeMonitorPersistenceError,
	UptimeMonitorValidationError,
} from "@maple/domain/http"
import {
	AlertDestinationId,
	AlertRuleId,
	UptimeIntervalSeconds,
	UptimeMonitorId,
	UptimeMonitorKind,
	OrgId,
	type UserId,
} from "@maple/primitives"
import type { UptimeCheckReport, UptimeMonitorConfig, UptimeProbeConfig } from "@maple/domain/uptime"
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { HttpClient } from "effect/http"
import type { MapleDb } from "@maple/db/client"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { msToSqlTimestamp } from "@maple/backend-platform/time"
import { Env } from "@maple/backend-platform/Env"
import { secretKeyringFromEnv } from "@maple/backend-platform/SecretBox"
import { ensureWithinLimit, UptimeMonitorAllowance } from "./UptimeMonitorAllowance"
import { openConfigSecrets, sealConfigSecrets, type StoredUptimeHeaders } from "./uptime-headers"
import { upsertDailyCounts } from "./uptime-daily"
import {
	heartbeatCheckState,
	recordHeartbeatCheck,
	restartsHeartbeatWait,
	toUptimePersistenceError,
} from "./uptime-state"
import { makeManagedRuleWriter } from "../alerts/managed-rule-write"
import { lockOrgAlertRules } from "@maple/backend-notifications/alert-persistence"
import { keepComponentHistory } from "@maple/backend-alerting/status-pages/component-history"
import { bumpPagesForMonitors } from "@maple/backend-alerting/status-pages/outbox"
import { uptimeRuleFields } from "@maple/backend-alerting/AlertRuleModel"
import { deleteRuleRows } from "@maple/backend-alerting/AlertRulesService"
import {
	certificateOrigin,
	decodeStoredCheckState,
	encodeJson,
	foldReports,
	forgetCertificate,
	keepCertificate,
	probedReplacedTarget,
	probeRevision,
	selectCheckStates,
	selectMonitors,
	toCheckDetail,
	toMonitorRecord,
	UpdatedStateRow,
	type CheckStateRow,
	type MonitorWithStateRow,
	type UptimeMonitorRecord,
	type UptimeMonitorStateView,
} from "./uptime-check-folding"
import { makeTestHttp, type UptimeHttpTestResult } from "./uptime-http-probe-test"
import {
	DEFAULT_FAILURES_TO_DOWN,
	DEFAULT_INTERVAL_SECONDS,
	decodeConfig,
	decodeStoredConfig,
	invalid,
	keepRedacted,
	notFound,
	refuseRedactedForNewOrigin,
	validateConfig,
	validateFailuresToDown,
	validateName,
	validateServiceName,
} from "./uptime-monitor-validation"

export { certificateOrigin, toCheckDetail }
export type { UptimeHttpTestResult, UptimeMonitorRecord, UptimeMonitorStateView }

/** The state changed between a ping's read and its write; the ping is read and applied again. */
class UptimeHeartbeatPingConflict extends Schema.TaggedError<UptimeHeartbeatPingConflict>()(
	"@maple/backend/uptime/HeartbeatPingConflict",
	{ message: Schema.String },
) {}

/** Attempts after the first before a ping that keeps losing its race gives up with a 503. */
const PING_CONFLICT_RETRIES = 4

/** An unknown, disabled or non-heartbeat token was pinged. */
export class UptimeHeartbeatNotFound extends Schema.TaggedError<UptimeHeartbeatNotFound>()(
	"@maple/backend/uptime/HeartbeatNotFound",
	{ message: Schema.String },
) {}

const writeUptimeRule = makeManagedRuleWriter(
	(message) => new UptimeMonitorValidationError({ message }),
	(name) => `An alert rule or monitor named '${name}' already exists; pick another name`,
)

export interface CreateUptimeMonitorInput {
	readonly name: string
	readonly kind: UptimeMonitorKind
	readonly config: UptimeMonitorConfig
	readonly intervalSeconds?: UptimeIntervalSeconds
	readonly failuresToDown?: number
	readonly serviceName?: string | null
	readonly enabled?: boolean
	readonly destinationIds?: ReadonlyArray<AlertDestinationId>
	readonly createdBy: UserId
}

export interface UpdateUptimeMonitorInput {
	readonly name?: string
	readonly config?: UptimeMonitorConfig
	readonly intervalSeconds?: UptimeIntervalSeconds
	readonly failuresToDown?: number
	readonly serviceName?: string | null
	readonly enabled?: boolean
	readonly destinationIds?: ReadonlyArray<AlertDestinationId>
	/** Recorded on the backing alert rule. */
	readonly updatedBy: UserId
}

/** A probe target as the scraper needs it, before the route adds the org's ingest key. */
export interface UptimeProbeTargetRow {
	readonly id: UptimeMonitorId
	readonly orgId: OrgId
	readonly name: string
	readonly serviceName: string | null
	readonly intervalSeconds: number
	readonly config: UptimeProbeConfig
	/** Names the settings to probe; reports echo it (see `probedReplacedTarget`). */
	readonly revision: number
}

export interface UptimeMonitorsServiceApi {
	readonly list: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<UptimeMonitorRecord>, UptimeMonitorPersistenceError>
	readonly get: (
		orgId: OrgId,
		monitorId: UptimeMonitorId,
	) => Effect.Effect<UptimeMonitorRecord, UptimeMonitorNotFoundError | UptimeMonitorPersistenceError>
	readonly create: (
		orgId: OrgId,
		input: CreateUptimeMonitorInput,
	) => Effect.Effect<
		UptimeMonitorRecord,
		UptimeMonitorValidationError | UptimeMonitorPersistenceError | UptimeMonitorLimitReachedError
	>
	readonly update: (
		orgId: OrgId,
		monitorId: UptimeMonitorId,
		input: UpdateUptimeMonitorInput,
	) => Effect.Effect<
		UptimeMonitorRecord,
		UptimeMonitorNotFoundError | UptimeMonitorValidationError | UptimeMonitorPersistenceError
	>
	readonly delete: (
		orgId: OrgId,
		monitorId: UptimeMonitorId,
	) => Effect.Effect<UptimeMonitorId, UptimeMonitorNotFoundError | UptimeMonitorPersistenceError>
	/** Every enabled http/tcp/dns monitor across orgs, for the scraper. */
	readonly listProbeTargets: Effect.Effect<
		ReadonlyArray<UptimeProbeTargetRow>,
		UptimeMonitorPersistenceError
	>
	/** Applies a batch of scraper results; returns how many monitors changed. */
	readonly recordChecks: (
		reports: ReadonlyArray<UptimeCheckReport>,
	) => Effect.Effect<number, UptimeMonitorPersistenceError>
	/** A heartbeat ping: `ok` marks the monitor up, a failure marks it down at once. */
	readonly recordPing: (
		token: string,
		ok: boolean,
	) => Effect.Effect<void, UptimeHeartbeatNotFound | UptimeMonitorPersistenceError>
	/** Runs one HTTP check now, saving nothing. */
	readonly testHttp: (
		config: UptimeMonitorConfig,
	) => Effect.Effect<UptimeHttpTestResult, UptimeMonitorValidationError>
}

const newHeartbeatToken = () => randomBytes(18).toString("base64url")

export class UptimeMonitorsService extends Context.Service<UptimeMonitorsService, UptimeMonitorsServiceApi>()(
	"@maple/backend/services/uptime/UptimeMonitorsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "UptimeMonitorsService", toUptimePersistenceError)
			const env = yield* Env
			const allowance = yield* UptimeMonitorAllowance
			const baseClient = yield* HttpClient.HttpClient
			const testHttp = makeTestHttp(baseClient)
			const apiBaseUrl = Str.replace(/\/+$/u, "")(env.MAPLE_API_BASE_URL)
			const keyring = yield* secretKeyringFromEnv(
				env,
				(message) => new UptimeMonitorPersistenceError({ message }),
			)
			const sealHeaders = (orgId: OrgId, id: UptimeMonitorId, config: UptimeMonitorConfig) =>
				sealConfigSecrets(
					keyring,
					{ orgId, id },
					config,
					(reason) =>
						new UptimeMonitorPersistenceError({
							message: `Headers and body of uptime monitor ${id} could not be sealed: ${reason}`,
						}),
				)

			const openHeaders = (
				row: { readonly orgId: OrgId; readonly id: UptimeMonitorId } & StoredUptimeHeaders,
				config: UptimeMonitorConfig,
			) =>
				openConfigSecrets(
					keyring,
					row,
					config,
					(reason) =>
						new UptimeMonitorPersistenceError({
							message: `Stored headers and body of uptime monitor ${row.id} could not be opened: ${reason}`,
						}),
				)

			const toRecord = (row: MonitorWithStateRow) => toMonitorRecord(row, apiBaseUrl, openHeaders)

			const requireMonitor = Effect.fn("UptimeMonitorsService.requireMonitor")(function* (
				orgId: OrgId,
				monitorId: UptimeMonitorId,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						selectMonitors()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(monitorId)])
							.limit(1),
					),
				)
				const row = rows[0]
				if (row === undefined) return yield* notFound(monitorId)
				return yield* toRecord(row)
			})

			const list = Effect.fn("UptimeMonitorsService.list")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const rows = yield* dbExecute((db) =>
					db.run(
						selectMonitors()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["createdAt", "desc"], ["id", "desc"]),
					),
				)
				return yield* Effect.forEach(rows, toRecord)
			})

			const get = Effect.fn("UptimeMonitorsService.get")(function* (
				orgId: OrgId,
				monitorId: UptimeMonitorId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.uptime.monitor_id": monitorId })
				return yield* requireMonitor(orgId, monitorId)
			})

			/**
			 * The per-org lock monitor creates (and alert rule writes) take inside their transaction,
			 * so two concurrent creates cannot both pass a full plan.
			 */
			const lockOrgMonitors = lockOrgAlertRules

			/**
			 * Monitors counted against the plan `orgId` bills to: the billing org's and every member's,
			 * since a member draws on its billing org's allowance. Takes that pool's lock too.
			 */
			const countPooledMonitors = (db: MapleDb, orgId: OrgId) =>
				Effect.gen(function* () {
					// Shared with other creates, exclusive with link writes: the pool cannot change mid-count.
					yield* db.execute(
						Orm.sql`select pg_advisory_xact_lock_shared(hashtext('org_billing_links'))`,
					)
					// Deletion gives the monitors' usage back once; one created after that would stay billed.
					if (yield* isBeingDeleted(db, [orgId]))
						return yield* new UptimeMonitorValidationError({
							message: "That organization is currently being deleted.",
						})
					const [link] = yield* db.run(
						PG.from(OrgBillingLinks)
							.select(($) => ({ billingOrgId: $.billingOrgId }))
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					)
					const payer = link?.billingOrgId ?? orgId
					yield* db.execute(
						Orm.sql`select pg_advisory_xact_lock(hashtext(${payer}), hashtext('uptime_monitor_pool'))`,
					)
					const members = yield* db.run(
						PG.from(OrgBillingLinks)
							.select(($) => ({ orgId: $.orgId }))
							.where(($) => [$.billingOrgId.eq(payer)]),
					)
					const pool = [payer, ...Arr.map(members, (member) => member.orgId)]
					const rows = yield* db.run(
						PG.from(UptimeMonitors)
							.select(() => ({ count: PG.count() }))
							.where(($) => [PG.inList($.orgId, pool)]),
					)
					return { count: Number(rows[0]?.count ?? 0), payer: ownBillingCustomer(payer) }
				})

			const create = Effect.fn("UptimeMonitorsService.create")(function* (
				orgId: OrgId,
				input: CreateUptimeMonitorInput,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.uptime.kind": input.kind })
				const name = yield* validateName(input.name)
				const config = yield* validateConfig(input.kind, input.config)
				const failuresToDown = yield* validateFailuresToDown(
					input.failuresToDown ?? DEFAULT_FAILURES_TO_DOWN,
				)
				// The cap is read before the transaction, for the payer as it stands now, so no Autumn
				// call runs under the link lock. Re-read under the lock only if a link moved it since.
				const [linked] = yield* dbExecute((db) =>
					db.run(
						PG.from(OrgBillingLinks)
							.select(($) => ({ billingOrgId: $.billingOrgId }))
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)
				const expectedPayer = ownBillingCustomer(linked?.billingOrgId ?? orgId)
				const expectedLimit = yield* allowance.limit(expectedPayer)

				const now = yield* Clock.currentTimeMillis
				const id = UptimeMonitorId.make(randomUUID())
				const stored = yield* sealHeaders(orgId, id, config)
				const ruleId = AlertRuleId.make(randomUUID())
				const enabled = input.enabled !== false
				const serviceName = yield* validateServiceName(input.serviceName ?? null)
				const destinationIds = Arr.dedupe(input.destinationIds ?? [])
				const payer = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// One lock for the count and the rule checks: concurrent creates cannot both pass a full plan.
							yield* lockOrgMonitors(db, orgId)
							const pooled = yield* countPooledMonitors(db, orgId)
							// A link landing a moment ago changes both the pool and whose plan caps it.
							const limit =
								pooled.payer === expectedPayer
									? expectedLimit
									: yield* allowance.limit(pooled.payer)
							yield* ensureWithinLimit(limit, pooled.count)
							yield* writeUptimeRule(db, {
								orgId,
								id: ruleId,
								fields: uptimeRuleFields({ name, serviceName, enabled, destinationIds }),
								actor: input.createdBy,
								now,
								operation: "insert",
							})
							yield* db.run(
								PG.insertInto(UptimeMonitors).values({
									id,
									orgId,
									name,
									kind: config._tag,
									...stored,
									intervalSeconds: input.intervalSeconds ?? DEFAULT_INTERVAL_SECONDS,
									failuresToDown,
									serviceName,
									alertRuleId: ruleId,
									heartbeatToken: config._tag === "heartbeat" ? newHeartbeatToken() : null,
									enabled,
									createdBy: input.createdBy,
									createdAt: now,
									updatedAt: now,
								}),
							)
							yield* db.run(
								PG.insertInto(UptimeMonitorStates).values({
									monitorId: id,
									orgId,
									status: enabled ? "pending" : "paused",
									consecutiveFailures: 0,
									consecutiveSuccesses: 0,
									statusChangedAt: null,
									lastCheckJson: null,
									recentJson: [],
									lastPingAt: null,
									updatedAt: now,
								}),
							)
							// Metered to the payer this create was counted against, even if a link lands next.
							return pooled.payer
						}),
					),
				)
				yield* allowance.track(payer, id, 1)
				return yield* requireMonitor(orgId, id).pipe(
					Effect.catchTag("@maple/http/errors/UptimeMonitorNotFoundError", () =>
						Effect.fail(
							new UptimeMonitorPersistenceError({
								message: "Created uptime monitor not found",
							}),
						),
					),
				)
			})

			const update = Effect.fn("UptimeMonitorsService.update")(function* (
				orgId: OrgId,
				monitorId: UptimeMonitorId,
				input: UpdateUptimeMonitorInput,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.uptime.monitor_id": monitorId })
				const now = yield* Clock.currentTimeMillis

				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Lock, then re-read: `[redacted]` restoration, origin-change validation,
							// header sealing, and the backing rule all run against the locked row so
							// concurrent secret rotations or origin changes are never clobbered, and a
							// concurrent delete either finished first or waits for this one.
							yield* lockOrgMonitors(db, orgId)
							// A ping takes no org lock, so hold its row too, or a reset below erases it.
							yield* db.run(
								PG.from(UptimeMonitorStates)
									.select("monitorId")
									.where(($) => [$.orgId.eq(orgId), $.monitorId.eq(monitorId)])
									.forUpdate(),
							)
							const lockedRows = yield* db.run(
								selectMonitors()
									.where(($) => [$.orgId.eq(orgId), $.id.eq(monitorId)])
									.limit(1),
							)
							const lockedRow = lockedRows[0]
							if (lockedRow === undefined) return yield* notFound(monitorId)
							const locked = yield* toRecord(lockedRow)
							if (input.config !== undefined && input.config._tag !== locked.kind) {
								return yield* invalid(
									`A ${locked.kind} monitor cannot become ${input.config._tag}; create a new monitor instead`,
								)
							}
							if (input.serviceName !== undefined) yield* validateServiceName(input.serviceName)
							if (input.config !== undefined)
								yield* refuseRedactedForNewOrigin(locked.config, input.config)
							const keptConfig =
								input.config !== undefined
									? yield* keepRedacted(locked.config, input.config)
									: undefined
							const config =
								keptConfig !== undefined
									? yield* validateConfig(locked.kind, keptConfig)
									: undefined
							const stored =
								config !== undefined
									? yield* sealHeaders(orgId, monitorId, config)
									: undefined
							const name =
								input.name !== undefined ? yield* validateName(input.name) : undefined
							const failuresToDown =
								input.failuresToDown !== undefined
									? yield* validateFailuresToDown(input.failuresToDown)
									: undefined
							const settingsChanged =
								config !== undefined ||
								input.intervalSeconds !== undefined ||
								failuresToDown !== undefined
							const rule = {
								name: name ?? locked.name,
								serviceName:
									input.serviceName === undefined ? locked.serviceName : input.serviceName,
								enabled: input.enabled ?? locked.enabled,
								destinationIds:
									input.destinationIds === undefined
										? locked.destinationIds
										: Arr.dedupe(input.destinationIds),
							}
							// The backing rule is written only when it changes: alert_rules is Electric-synced.
							const ruleMissing =
								locked.alertRuleId === null || lockedRow.destinationIdsJson === null
							const ruleChanged =
								ruleMissing ||
								rule.name !== locked.name ||
								rule.serviceName !== locked.serviceName ||
								rule.enabled !== locked.enabled ||
								rule.destinationIds.length !== locked.destinationIds.length ||
								Arr.some(
									rule.destinationIds,
									(id, index) => id !== locked.destinationIds[index],
								)
							const ruleId = locked.alertRuleId ?? AlertRuleId.make(randomUUID())
							const enabledChange =
								input.enabled !== undefined && input.enabled !== locked.enabled
									? Option.some(input.enabled)
									: Option.none<boolean>()
							if (ruleChanged) {
								yield* writeUptimeRule(db, {
									orgId,
									id: ruleId,
									fields: uptimeRuleFields(rule),
									actor: input.updatedBy,
									now,
									operation: ruleMissing ? "insert" : "update",
								})
							}
							yield* db.run(
								PG.update(UptimeMonitors)
									.set({
										...(locked.alertRuleId === null
											? { alertRuleId: ruleId }
											: undefined),
										...Option.match(Option.fromUndefinedOr(name), {
											onNone: () => undefined,
											onSome: (name) => ({ name }),
										}),
										...stored,
										...Option.match(Option.fromUndefinedOr(input.intervalSeconds), {
											onNone: () => undefined,
											onSome: (intervalSeconds) => ({ intervalSeconds }),
										}),
										...Option.match(Option.fromUndefinedOr(failuresToDown), {
											onNone: () => undefined,
											onSome: (failuresToDown) => ({ failuresToDown }),
										}),
										...Option.match(Option.fromUndefinedOr(input.serviceName), {
											onNone: () => undefined,
											onSome: (serviceName) => ({ serviceName }),
										}),
										...Option.match(Option.fromUndefinedOr(input.enabled), {
											onNone: () => undefined,
											onSome: (enabled) => ({ enabled }),
										}),
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(monitorId)]),
							)
							// A certificate belongs to the host that presented it: a new target forgets it,
							// whether or not the same edit pauses or resumes the monitor.
							if (
								config !== undefined &&
								certificateOrigin(config) !== certificateOrigin(locked.config)
							) {
								yield* forgetCertificate(db, orgId, monitorId)
							}
							const waitsAfresh =
								config !== undefined &&
								restartsHeartbeatWait(
									{
										config: locked.config,
										createdAt: locked.createdAt,
										status: locked.state.status,
										statusChangedAt: locked.state.statusChangedAt,
										lastPingAt: locked.state.lastPingAt,
										lastCheckAt: locked.state.lastCheck?.at ?? null,
									},
									config,
									now,
								)
							// Pause parks the state; resume and a rescheduled heartbeat start over from `pending`.
							if (Option.isNone(enabledChange) && !waitsAfresh) {
								// New settings drop check batches computed from the old ones (they fence on it).
								if (settingsChanged) {
									yield* db.run(
										PG.update(UptimeMonitorStates)
											.set({ updatedAt: now })
											.where(($) => [$.orgId.eq(orgId), $.monitorId.eq(monitorId)]),
									)
								}
								return
							}
							yield* db.run(
								PG.update(UptimeMonitorStates)
									.set({
										status: Option.getOrElse(enabledChange, () => true)
											? "pending"
											: "paused",
										consecutiveFailures: 0,
										consecutiveSuccesses: 0,
										statusChangedAt: now,
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.monitorId.eq(monitorId)]),
							)
							// A paused monitor no longer marks its components down.
							yield* bumpPagesForMonitors(db, orgId, [monitorId])
						}),
					),
				)
				return yield* requireMonitor(orgId, monitorId)
			})

			const remove = Effect.fn("UptimeMonitorsService.delete")(function* (
				orgId: OrgId,
				monitorId: UptimeMonitorId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.uptime.monitor_id": monitorId })
				const now = yield* Clock.currentTimeMillis
				// The backing rule goes with the monitor, through the rule delete's own cascade.
				const deleted = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// The lock update and rule writes take, so neither recreates a rule for a gone monitor.
							yield* lockOrgMonitors(db, orgId)
							// Shared with creates, exclusive with link writes: a link's monitor count stays exact.
							yield* db.execute(
								Orm.sql`select pg_advisory_xact_lock_shared(hashtext('org_billing_links'))`,
							)
							// Before the delete: its components lose the monitor (FK set null) and their bars.
							yield* bumpPagesForMonitors(db, orgId, [monitorId])
							yield* keepComponentHistory(db, orgId, { monitorId }, now)
							const removed = yield* db.run(
								PG.deleteFrom(UptimeMonitors)
									.where(($) => [$.orgId.eq(orgId), $.id.eq(monitorId)])
									.returning("id", "alertRuleId"),
							)
							const ruleId = removed[0]?.alertRuleId ?? null
							if (ruleId !== null) yield* deleteRuleRows(db, orgId, ruleId)
							// The payer as of this delete: a link or unlink after it moves the rest.
							const [link] = yield* db.run(
								PG.from(OrgBillingLinks)
									.select(($) => ({ billingOrgId: $.billingOrgId }))
									.where(($) => [$.orgId.eq(orgId)])
									.limit(1),
							)
							return { removed, payer: ownBillingCustomer(link?.billingOrgId ?? orgId) }
						}),
					),
				)
				if (deleted.removed.length === 0) return yield* notFound(monitorId)
				yield* allowance.track(deleted.payer, monitorId, -1)
				return monitorId
			})

			const listProbeTargets = Effect.gen(function* () {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(UptimeMonitors)
							.select(($) => ({
								id: $.id,
								orgId: $.orgId,
								name: $.name,
								serviceName: $.serviceName,
								intervalSeconds: $.intervalSeconds,
								configJson: PG.undecoded($.configJson),
								headersCiphertext: $.headersCiphertext,
								headersIv: $.headersIv,
								headersTag: $.headersTag,
								revision: probeRevision($),
							}))
							.where(($) => [
								$.enabled.eq(true),
								$.kind.in_("http", "tcp", "dns", "multistep"),
							]),
					),
				)
				// A config that no longer decodes, headers that no longer open, or a config past the size
				// limits skip their monitor, never the scraper's whole list.
				const targets = yield* Effect.forEach(rows, (row) =>
					decodeStoredConfig(row.configJson).pipe(
						Effect.mapError(() => "The stored config does not decode"),
						Effect.flatMap((config) =>
							Effect.mapError(
								openHeaders(row, config),
								() => "The sealed headers and body do not open",
							),
						),
						Effect.flatMap((config) =>
							Effect.mapError(
								decodeConfig(config),
								() =>
									"The config is past the size limits; saving it again within them runs it",
							),
						),
						Effect.map((config): ReadonlyArray<UptimeProbeTargetRow> =>
							config._tag === "heartbeat"
								? []
								: [
										{
											id: row.id,
											orgId: row.orgId,
											name: row.name,
											serviceName: row.serviceName,
											intervalSeconds: row.intervalSeconds,
											config,
											revision: row.revision,
										},
									],
						),
						// A fixed reason: a decode error may quote the config, opened headers included.
						Effect.catch((reason) =>
							Effect.logWarning(
								"Skipping uptime monitor whose config or headers cannot be read",
							).pipe(
								Effect.annotateLogs({ monitorId: row.id, orgId: row.orgId, reason }),
								Effect.as([]),
							),
						),
					),
				)
				return Arr.flatten(targets)
			}).pipe(Effect.withSpan("UptimeMonitorsService.listProbeTargets"))

			const recordChecks = Effect.fn("UptimeMonitorsService.recordChecks")(function* (
				reports: ReadonlyArray<UptimeCheckReport>,
			) {
				const [firstId, ...restIds] = Arr.dedupe(Arr.map(reports, (report) => report.monitorId))
				if (firstId === undefined) return 0
				yield* Effect.annotateCurrentSpan({ "maple.uptime.report_count": reports.length })
				// System path: the batch spans orgs, so the read is by id only.
				const stored = yield* dbExecute((db) =>
					db.run(
						selectCheckStates().where(($) => [$.id.in_(firstId, ...restIds), $.enabled.eq(true)]),
					),
				)
				// A row that no longer decodes is skipped, so it cannot fail every org's batch.
				const rows = yield* Effect.forEach(stored, (row) =>
					decodeStoredCheckState(row).pipe(
						Effect.map((decoded): ReadonlyArray<CheckStateRow> => [{ ...row, ...decoded }]),
						Effect.catchTag("SchemaError", (error) =>
							Effect.logWarning("Skipping uptime monitor with an undecodable state row").pipe(
								Effect.annotateLogs({
									monitorId: row.id,
									orgId: row.orgId,
									cause: error.message,
								}),
								Effect.as([]),
							),
						),
					),
				).pipe(Effect.map(Arr.flatten))
				const rowsById = new Map(Arr.map(rows, (row) => [row.id, row]))
				const now = yield* Clock.currentTimeMillis
				const states = Arr.flatMap(
					Rec.values(Arr.groupBy(reports, (report) => report.monitorId)),
					(group) => {
						const row = rowsById.get(Arr.headNonEmpty(group).monitorId)
						if (row === undefined || row.kind === "heartbeat") return []
						// A report at or before the stored last check is a retry of one already applied. One that
						// probed settings edited since says nothing about the current target.
						const after =
							row.lastCheckJson === null ? Number.NEGATIVE_INFINITY : row.lastCheckJson.at
						const fresh = Arr.sort(
							Arr.filter(
								group,
								(report) =>
									report.checkedAt > after &&
									!probedReplacedTarget(report, row.targetRevision),
							),
							Order.mapInput(Order.Number, (report: UptimeCheckReport) => report.checkedAt),
						)
						const last = Arr.last(fresh)
						if (Option.isNone(last)) return []
						const folded = foldReports(row, fresh)
						return [
							{
								monitorId: row.id,
								orgId: row.orgId,
								status: folded.snapshot.status,
								consecutiveFailures: folded.snapshot.consecutiveFailures,
								consecutiveSuccesses: folded.snapshot.consecutiveSuccesses,
								statusChangedAt: folded.statusChangedAt,
								// Folded in order, so a renewal earlier in a retried batch is not lost to a later failure.
								lastCheckJson: Arr.reduce(fresh, row.lastCheckJson, (previous, report) =>
									report.targetRevision === undefined
										? keepCertificate(toCheckDetail(report, previous), previous)
										: toCheckDetail(report, previous),
								),
								recentJson: folded.recent,
								readUpdatedAt: row.stateUpdatedAt,
								updatedAt: now,
								daily: folded.daily,
								statusChanged: folded.snapshot.status !== row.status,
							},
						]
					},
				)
				if (states.length === 0) return 0
				const stateById = new Map(Arr.map(states, (state) => [state.monitorId, state]))
				const values = Orm.sql.join(
					Arr.map(
						states,
						(state) =>
							Orm.sql`(${state.monitorId}::text, ${state.status}::text, ${state.consecutiveFailures}::int4, ${state.consecutiveSuccesses}::int4, ${state.statusChangedAt === null ? null : msToSqlTimestamp(state.statusChangedAt)}::timestamptz, ${encodeJson(state.lastCheckJson)}::jsonb, ${encodeJson(state.recentJson)}::jsonb, ${msToSqlTimestamp(state.readUpdatedAt)}::timestamptz, ${msToSqlTimestamp(state.updatedAt)}::timestamptz)`,
					),
					Orm.sql`, `,
				)
				// One UPDATE for the batch: a monitor deleted, paused or resumed since the read no longer
				// matches its read `updated_at`, so stale results never overwrite the newer state.
				const changed = new Set(
					Arr.map(
						Arr.filter(states, (state) => state.statusChanged),
						(state) => state.monitorId,
					),
				)
				const updated = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const rows = yield* db.query(
								Orm.sql`
							UPDATE uptime_monitor_states AS s SET
								status = v.status,
								consecutive_failures = v.consecutive_failures,
								consecutive_successes = v.consecutive_successes,
								status_changed_at = v.status_changed_at,
								last_check_json = v.last_check_json,
								recent_json = v.recent_json,
								updated_at = v.updated_at
							FROM (VALUES ${values}) AS v(monitor_id, status, consecutive_failures, consecutive_successes, status_changed_at, last_check_json, recent_json, read_updated_at, updated_at)
							WHERE s.monitor_id = v.monitor_id
								AND date_trunc('milliseconds', s.updated_at) = v.read_updated_at
								AND s.status <> 'paused'
							RETURNING s.monitor_id`,
								UpdatedStateRow,
							)
							// Only applied reports count, so a retried batch never double counts a day.
							const applied = Arr.map(rows, (row) => UptimeMonitorId.make(row.monitor_id))
							yield* upsertDailyCounts(
								db,
								Arr.flatMap(applied, (monitorId) => {
									const state = stateById.get(monitorId)
									return state === undefined
										? []
										: Arr.map(state.daily, (count) => ({
												monitorId,
												orgId: state.orgId,
												count,
											}))
								}),
							)
							const flipped = Arr.flatMap(applied, (monitorId) => {
								const state = stateById.get(monitorId)
								return state === undefined || !changed.has(monitorId) ? [] : [state]
							})
							yield* Effect.forEach(
								Rec.toEntries(Arr.groupBy(flipped, (state) => state.orgId)),
								([orgId, group]) =>
									bumpPagesForMonitors(
										db,
										OrgId.make(orgId),
										Arr.map(group, (state) => state.monitorId),
									),
								{ discard: true },
							)
							return rows
						}),
					),
				)
				return updated.length
			})

			// Heartbeats are a public hot path: no spans of its own beyond the two queries.
			const applyPing = Effect.fnUntraced(function* (token: string, ok: boolean) {
				const rows = yield* dbExecute((db) =>
					db.run(
						selectMonitors()
							.where(($) => [$.heartbeatToken.eq(token)])
							.limit(1),
					),
				)
				const row = rows[0]
				if (row === undefined || !row.enabled || row.kind !== "heartbeat") {
					return yield* new UptimeHeartbeatNotFound({ message: "No such heartbeat" })
				}
				const now = yield* Clock.currentTimeMillis
				const written = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const updated = yield* db.run(
								PG.update(UptimeMonitorStates)
									.set({
										...heartbeatCheckState(
											row,
											now,
											ok,
											ok ? null : "The job reported a failure",
										),
										lastPingAt: now,
									})
									// Fenced on the state read: a ping or pause in between changes the counters or
									// `updated_at`, and this ping is read and applied again instead of overwriting it.
									.where(($) => [
										$.orgId.eq(row.orgId),
										$.monitorId.eq(row.id),
										$.updatedAt.eq(row.stateUpdatedAt),
										$.consecutiveFailures.eq(row.consecutiveFailures),
										$.consecutiveSuccesses.eq(row.consecutiveSuccesses),
										$.status.neq("paused"),
									])
									.returning("monitorId"),
							)
							if (updated.length === 0) return updated
							yield* recordHeartbeatCheck(db, row.orgId, row.id, row.status, { at: now, ok })
							return updated
						}),
					),
				)
				if (written.length === 0) {
					return yield* new UptimeHeartbeatPingConflict({
						message: "The heartbeat changed during the ping",
					})
				}
			})

			const recordPing = (token: string, ok: boolean) =>
				applyPing(token, ok).pipe(
					Effect.retry({
						times: PING_CONFLICT_RETRIES,
						while: (error) => error._tag === "@maple/backend/uptime/HeartbeatPingConflict",
					}),
					Effect.catchTag("@maple/backend/uptime/HeartbeatPingConflict", (error) =>
						Effect.fail(
							new UptimeMonitorPersistenceError({ message: error.message, cause: error }),
						),
					),
				)

			return {
				list,
				get,
				create,
				update,
				delete: remove,
				listProbeTargets,
				recordChecks,
				recordPing,
				testHttp,
			} satisfies UptimeMonitorsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(UptimeMonitorAllowance.layer))
}
