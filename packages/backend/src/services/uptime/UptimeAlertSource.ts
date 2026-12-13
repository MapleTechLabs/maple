import { randomUUID } from "node:crypto"
import { heartbeatCheckState, recordHeartbeatCheck, toUptimePersistenceError } from "./uptime-state"
import { lockOrgAlertRules } from "@maple/backend/services/alerts/alert-persistence"
import * as PG from "@maple-dev/effect-orm/postgres"
import { writeUptimeRule } from "./uptime-rule"
import { UptimeMonitorStates, UptimeMonitors } from "@maple/db/tables"
import { UNGROUPED_GROUP_KEY, UptimeMonitorPersistenceError } from "@maple/domain/http"
import {
	AlertRuleId,
	type OrgId,
	type UptimeMonitorId,
	type UptimeMonitorStatus,
	type UserId,
} from "@maple/primitives"
import {
	describeCertificateExpiry,
	describeMissedHeartbeat,
	describeStaleProbe,
	isCertificateExpiring,
	UPTIME_CERTIFICATE_GROUP_KEY,
	type UptimeCertificate,
	heartbeatDeadline,
	probeStaleAfterMs,
	type UptimeMonitorConfig,
} from "@maple/domain/uptime"
import { Number as Num, Clock, Context, Effect, Layer, Option, Ref, Array as Arr } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { UPTIME_OBSERVED_VALUE, uptimeRuleFields } from "@maple/backend/services/alerts/AlertRuleModel"

/** What an `uptime` alert rule observes for its monitor on one tick, one per group. */
export interface UptimeAlertObservation {
	/**
	 * The monitor's service when linked, so a down monitor is a cause in that service's health;
	 * {@link UPTIME_CERTIFICATE_GROUP_KEY} for its certificate.
	 */
	readonly groupKey: string
	/** A step of `UPTIME_OBSERVED_VALUE`: down, certificate expiring, or healthy. */
	readonly value: number
	/** No recent check vouches for an `up` or `pending` probe: the rule has no data, not a healthy check. */
	readonly stale: boolean
	/** The failing check's error, e.g. `Status 503, expected 2xx`, or why it is stale; null while up. */
	readonly detail: string | null
	/** How notifications and the incident name the group, when its key is not a service. */
	readonly groupLabel?: string
}

export { UPTIME_CERTIFICATE_GROUP_KEY }

/**
 * The monitor's own group: its service, or the ungrouped key. A service saved as the certificate
 * group's key (now refused, possible before) is ungrouped, so the two groups never share incidents.
 */
export const outageGroupKey = (serviceName: string | null): string =>
	serviceName === null || serviceName === UPTIME_CERTIFICATE_GROUP_KEY ? UNGROUPED_GROUP_KEY : serviceName

/**
 * The certificate group's observation: a warning value inside the expiry window, healthy before it.
 * None when the monitor has seen no certificate (not HTTPS, or no handshake completed yet).
 */
export const certificateObservation = (
	certificate: UptimeCertificate | undefined,
	nowMs: number,
): Option.Option<UptimeAlertObservation> => {
	if (certificate === undefined) return Option.none()
	const expiring = isCertificateExpiring(certificate, nowMs)
	return Option.some({
		groupKey: UPTIME_CERTIFICATE_GROUP_KEY,
		value: expiring ? UPTIME_OBSERVED_VALUE.certificateExpiring : UPTIME_OBSERVED_VALUE.healthy,
		stale: false,
		detail: describeCertificateExpiry(certificate, nowMs),
		groupLabel:
			certificate.subject === "" ? "TLS certificate" : `TLS certificate (${certificate.subject})`,
	})
}

/** The heartbeat fields the overdue check reads. */
export interface HeartbeatWatch {
	readonly config: UptimeMonitorConfig
	readonly enabled: boolean
	readonly status: UptimeMonitorStatus
	readonly statusChangedAt: number | null
	readonly lastPingAt: number | null
	readonly createdAt: number
}

/**
 * True when a heartbeat missed its schedule plus grace. Waiting starts at the last ping, or at
 * creation or resume for a `pending` monitor, so a resumed monitor gets a full period first.
 */
export const isHeartbeatOverdue = (monitor: HeartbeatWatch, nowMs: number): boolean => {
	if (monitor.config._tag !== "heartbeat" || !monitor.enabled) return false
	if (monitor.status !== "up" && monitor.status !== "pending") return false
	const waitingSince =
		monitor.status === "pending"
			? Num.ReducerMax.combineAll([
					monitor.lastPingAt ?? 0,
					monitor.statusChangedAt ?? 0,
					monitor.createdAt,
				])
			: (monitor.lastPingAt ?? monitor.createdAt)
	return Option.exists(heartbeatDeadline(monitor.config, waitingSince), (deadline) => nowMs > deadline)
}

/** The probe fields the staleness check reads. */
export interface ProbeWatch {
	readonly config: UptimeMonitorConfig
	readonly intervalSeconds: number
	readonly enabled: boolean
	readonly status: UptimeMonitorStatus
	readonly statusChangedAt: number | null
	readonly lastCheckJson: { readonly at: number } | null
	readonly createdAt: number
}

/**
 * True when an http, tcp or dns monitor that reads `up` or `pending` has had no check result for
 * `probeStaleAfterMs`. A `pending` one waits from its creation or resume. A `down` one is never
 * stale: its open incident stays until a check says otherwise.
 */
export const isProbeStale = (monitor: ProbeWatch, nowMs: number): boolean => {
	if (monitor.config._tag === "heartbeat" || !monitor.enabled) return false
	if (monitor.status !== "up" && monitor.status !== "pending") return false
	const lastCheckAt = monitor.lastCheckJson?.at ?? 0
	const waitingSince =
		monitor.status === "pending"
			? Num.ReducerMax.combineAll([lastCheckAt, monitor.statusChangedAt ?? 0, monitor.createdAt])
			: Num.ReducerMax.combine(lastCheckAt, monitor.createdAt)
	return Num.subtract(nowMs, waitingSince) > probeStaleAfterMs(monitor.intervalSeconds)
}

export interface UptimeAlertSourceApi {
	/**
	 * The monitor behind `ruleId`, marking an overdue heartbeat down first and a probe with no recent
	 * check stale, plus its certificate once an HTTPS check has read one. Empty when no monitor owns
	 * the rule any more.
	 */
	readonly observe: (
		orgId: OrgId,
		ruleId: AlertRuleId,
		nowMs: number,
	) => Effect.Effect<ReadonlyArray<UptimeAlertObservation>, UptimeMonitorPersistenceError>
	/**
	 * Gives enabled monitors created before backing rules existed their rule, at most
	 * {@link MAX_RULE_BACKFILL} per call. Idempotent; once a pass finds none it is a no-op.
	 */
	readonly backfillRules: Effect.Effect<number, UptimeMonitorPersistenceError>
}

const MAX_RULE_BACKFILL = 100

interface MonitorWithoutRule {
	readonly id: UptimeMonitorId
	readonly orgId: OrgId
	readonly name: string
	readonly serviceName: string | null
	readonly enabled: boolean
	readonly createdBy: UserId
}

/**
 * The alert evaluator's view of uptime monitors. Its own service, with only the database,
 * so the alerting worker does not take on the monitor service's billing and HTTP dependencies.
 */
export class UptimeAlertSource extends Context.Service<UptimeAlertSource, UptimeAlertSourceApi>()(
	"@maple/backend/services/uptime/UptimeAlertSource",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "UptimeAlertSource", toUptimePersistenceError)

			const readMonitor = (orgId: OrgId, ruleId: AlertRuleId) =>
				dbExecute((db) =>
					db.run(
						PG.from(UptimeMonitors, "m")
							.innerJoin(UptimeMonitorStates, "s", (m, s) =>
								m.id.eq(s.monitorId).and(m.orgId.eq(s.orgId)),
							)
							.select(($) => ({
								id: $.id,
								configJson: $.configJson,
								intervalSeconds: $.intervalSeconds,
								serviceName: $.serviceName,
								enabled: $.enabled,
								createdAt: $.createdAt,
								status: $.s.status,
								consecutiveFailures: $.s.consecutiveFailures,
								consecutiveSuccesses: $.s.consecutiveSuccesses,
								statusChangedAt: $.s.statusChangedAt,
								lastCheckJson: $.s.lastCheckJson,
								recentJson: $.s.recentJson,
								lastPingAt: $.s.lastPingAt,
								stateUpdatedAt: $.s.updatedAt,
							}))
							.where(($) => [$.orgId.eq(orgId), $.alertRuleId.eq(ruleId)])
							.limit(1),
					),
				).pipe(Effect.map((rows) => Option.fromUndefinedOr(rows[0])))

			type MonitorRead = Option.Option.Value<Effect.Success<ReturnType<typeof readMonitor>>>

			/** The monitor as its state row says it is: down with the failing check's error, or not. */
			const asStored = (row: {
				readonly serviceName: string | null
				readonly status: UptimeMonitorStatus
				readonly lastCheckJson: { readonly error: string | null } | null
			}): UptimeAlertObservation => {
				const down = row.status === "down"
				return {
					groupKey: outageGroupKey(row.serviceName),
					value: down ? UPTIME_OBSERVED_VALUE.down : UPTIME_OBSERVED_VALUE.healthy,
					stale: false,
					detail: down ? (row.lastCheckJson?.error ?? "The check is failing") : null,
				}
			}

			/** The monitor's own observation, marking an overdue heartbeat down first. */
			const observeMonitor = Effect.fnUntraced(function* (
				orgId: OrgId,
				ruleId: AlertRuleId,
				row: MonitorRead,
				nowMs: number,
			) {
				const groupKey = outageGroupKey(row.serviceName)
				const watch = { ...row, config: row.configJson }
				// The scraper stopped reporting, or the API refuses its reports: say so, not "up".
				if (isProbeStale(watch, nowMs)) {
					yield* Effect.annotateCurrentSpan({
						"maple.uptime.monitor_id": row.id,
						"maple.uptime.checks_stale": true,
					})
					return Option.some<UptimeAlertObservation>({
						groupKey,
						value: UPTIME_OBSERVED_VALUE.healthy,
						stale: true,
						detail: describeStaleProbe(row.lastCheckJson?.at ?? null, nowMs),
					})
				}
				if (!isHeartbeatOverdue(watch, nowMs)) return Option.some(asStored(row))
				// Fenced on the state read above: a ping or check landing in between wins.
				const error = describeMissedHeartbeat(row.lastPingAt, nowMs)
				const marked = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const rows = yield* db.run(
								PG.update(UptimeMonitorStates)
									.set(heartbeatCheckState(row, nowMs, false, error))
									.where(($) => [
										$.orgId.eq(orgId),
										$.monitorId.eq(row.id),
										$.status.eq(row.status),
										$.updatedAt.eq(row.stateUpdatedAt),
									])
									.returning("monitorId"),
							)
							if (rows.length === 0) return rows
							// The miss counts as a down check, so the day's bar shows it, and pages showing it republish.
							yield* recordHeartbeatCheck(db, orgId, row.id, row.status, {
								at: nowMs,
								ok: false,
							})
							return rows
						}),
					),
				)
				yield* Effect.annotateCurrentSpan({
					"maple.uptime.monitor_id": row.id,
					"maple.uptime.heartbeat_overdue": marked.length > 0,
				})
				if (marked.length > 0)
					return Option.some<UptimeAlertObservation>({
						groupKey,
						value: UPTIME_OBSERVED_VALUE.down,
						stale: false,
						detail: error,
					})
				// A ping or failure landed between the read and the write: report what it left.
				const monitor = yield* readMonitor(orgId, ruleId)
				return Option.map(monitor, asStored)
			})

			const observe = Effect.fn("UptimeAlertSource.observe")(function* (
				orgId: OrgId,
				ruleId: AlertRuleId,
				nowMs: number,
			) {
				const read = yield* readMonitor(orgId, ruleId)
				if (Option.isNone(read)) return []
				const row = read.value
				const monitor = yield* observeMonitor(orgId, ruleId, row, nowMs)
				// The expiry date stays known while checks are stale or failing, so it is always observed.
				const certificate = certificateObservation(row.lastCheckJson?.certificate, nowMs)
				return Arr.getSomes([monitor, certificate])
			})

			// Monitors only lose the race to a rule at creation before this shipped: once none are
			// missing, the check is skipped for the life of the process.
			const backfillSettled = yield* Ref.make(false)

			const backfillOne = (monitor: MonitorWithoutRule) =>
				dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// The org lock rule writes take; the re-read makes a repeat a no-op.
							yield* lockOrgAlertRules(db, monitor.orgId)
							const still = yield* db.run(
								PG.from(UptimeMonitors)
									.select("id")
									.where(($) => [
										$.orgId.eq(monitor.orgId),
										$.id.eq(monitor.id),
										$.alertRuleId.isNull(),
									])
									.limit(1),
							)
							if (still.length === 0) return false
							const ruleId = AlertRuleId.make(randomUUID())
							const now = yield* Clock.currentTimeMillis
							yield* writeUptimeRule(db, {
								id: ruleId,
								orgId: monitor.orgId,
								fields: uptimeRuleFields({ ...monitor, destinationIds: [] }),
								now,
								actor: monitor.createdBy,
								operation: "insert",
							})
							yield* db.run(
								PG.update(UptimeMonitors)
									.set({ alertRuleId: ruleId })
									.where(($) => [$.orgId.eq(monitor.orgId), $.id.eq(monitor.id)]),
							)
							return true
						}),
					),
				)

			const backfillRules = Effect.gen(function* () {
				if (yield* Ref.get(backfillSettled)) return 0
				// System path across orgs: enabled monitors still missing their rule.
				const missing = yield* dbExecute((db) =>
					db.run(
						PG.from(UptimeMonitors)
							.select("id", "orgId", "name", "serviceName", "enabled", "createdBy")
							.where(($) => [$.alertRuleId.isNull(), $.enabled.eq(true)])
							.limit(MAX_RULE_BACKFILL),
					),
				)
				if (missing.length === 0) {
					yield* Ref.set(backfillSettled, true)
					return 0
				}
				// One monitor's failure must not stop the rest; it is retried on the next pass.
				const created = yield* Effect.forEach(missing, (monitor) =>
					backfillOne(monitor).pipe(
						Effect.catch((error) =>
							Effect.logWarning("Uptime rule backfill skipped a monitor").pipe(
								Effect.annotateLogs({
									monitorId: monitor.id,
									orgId: monitor.orgId,
									error: error.message,
								}),
								Effect.as(false),
							),
						),
					),
				)
				const count = Arr.filter(created, (made) => made).length
				yield* Effect.annotateCurrentSpan("maple.uptime.rules_backfilled", count)
				return count
			}).pipe(Effect.withSpan("UptimeAlertSource.backfillRules"))

			return { observe, backfillRules } satisfies UptimeAlertSourceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
