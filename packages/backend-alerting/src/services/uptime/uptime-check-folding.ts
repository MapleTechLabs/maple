import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb } from "@maple/db/client"
import {
	AlertRules,
	UptimeMonitorStates,
	UptimeMonitors,
	type UptimeMonitorRow,
	type UptimeMonitorStateRow,
} from "@maple/db/tables"
import { UptimeMonitorPersistenceError } from "@maple/domain/http"
import {
	AlertDestinationId,
	UptimeIntervalSeconds,
	UptimeMonitorKind,
	UptimeMonitorStatus,
	type AlertRuleId,
	type OrgId,
	type UptimeMonitorId,
} from "@maple/primitives"
import {
	appendRecentCheck,
	applyUptimeCheck,
	capCheckError,
	UptimeCheckDetail,
	UptimeRecentCheck,
	type UptimeCheckReport,
	type UptimeMonitorConfig,
	type UptimeMonitorStateSnapshot,
} from "@maple/domain/uptime"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { countCheck, type UptimeDailyCount } from "./uptime-daily"
import type { StoredUptimeHeaders } from "./uptime-headers"

export interface UptimeMonitorStateView {
	readonly status: UptimeMonitorStatus
	readonly consecutiveFailures: number
	readonly consecutiveSuccesses: number
	readonly statusChangedAt: number | null
	readonly lastCheck: UptimeCheckDetail | null
	readonly recent: ReadonlyArray<UptimeRecentCheck>
	readonly lastPingAt: number | null
}

export interface UptimeMonitorRecord {
	readonly id: UptimeMonitorId
	readonly orgId: OrgId
	readonly name: string
	readonly kind: UptimeMonitorKind
	readonly config: UptimeMonitorConfig
	readonly intervalSeconds: UptimeIntervalSeconds
	readonly failuresToDown: number
	readonly serviceName: string | null
	readonly enabled: boolean
	/** Where a down monitor notifies: the destinations of its backing alert rule. */
	readonly destinationIds: ReadonlyArray<AlertDestinationId>
	/** The hidden `uptime` alert rule that turns a down state into an incident. */
	readonly alertRuleId: AlertRuleId | null
	/** Heartbeats only: the full ping URL (`<api>/hb/<token>`). */
	readonly heartbeatUrl: string | null
	readonly state: UptimeMonitorStateView
	readonly createdAt: number
	readonly updatedAt: number
}

export type MonitorWithStateRow = Pick<
	UptimeMonitorRow,
	| "id"
	| "orgId"
	| "name"
	| "kind"
	| "configJson"
	| "headersCiphertext"
	| "headersIv"
	| "headersTag"
	| "intervalSeconds"
	| "failuresToDown"
	| "serviceName"
	| "alertRuleId"
	| "heartbeatToken"
	| "enabled"
	| "createdAt"
	| "updatedAt"
> & { readonly destinationIdsJson: ReadonlyArray<string> | null } & Pick<
		UptimeMonitorStateRow,
		| "status"
		| "consecutiveFailures"
		| "consecutiveSuccesses"
		| "statusChangedAt"
		| "lastCheckJson"
		| "recentJson"
		| "lastPingAt"
	> & { readonly stateUpdatedAt: number }

/** Every monitor with its state; each monitor gets its state row in the same transaction. */
export const selectMonitors = () =>
	PG.from(UptimeMonitors, "m")
		.innerJoin(UptimeMonitorStates, "s", (m, s) => m.id.eq(s.monitorId).and(m.orgId.eq(s.orgId)))
		.leftJoin(AlertRules, "r", (m, r) => m.alertRuleId.eq(r.id).and(m.orgId.eq(r.orgId)))
		.select(($) => ({
			id: $.id,
			orgId: $.orgId,
			name: $.name,
			kind: $.kind,
			configJson: $.configJson,
			headersCiphertext: $.headersCiphertext,
			headersIv: $.headersIv,
			headersTag: $.headersTag,
			intervalSeconds: $.intervalSeconds,
			failuresToDown: $.failuresToDown,
			serviceName: $.serviceName,
			alertRuleId: $.alertRuleId,
			destinationIdsJson: $.r.destinationIdsJson,
			heartbeatToken: $.heartbeatToken,
			enabled: $.enabled,
			createdAt: $.createdAt,
			updatedAt: $.updatedAt,
			status: $.s.status,
			consecutiveFailures: $.s.consecutiveFailures,
			consecutiveSuccesses: $.s.consecutiveSuccesses,
			statusChangedAt: $.s.statusChangedAt,
			lastCheckJson: $.s.lastCheckJson,
			recentJson: $.s.recentJson,
			lastPingAt: $.s.lastPingAt,
			stateUpdatedAt: $.s.updatedAt,
		}))

const decodeInterval = Schema.decodeUnknownEffect(UptimeIntervalSeconds)
export const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const decodeDestinationIds = Schema.decodeUnknownEffect(Schema.Array(AlertDestinationId))

export const UpdatedStateRow = Schema.Struct({ monitor_id: Schema.String })

/** Changes with what a probe reads, not with the monitor's name or alerting: a check in flight still counts then. */
export const probeRevision = (
	$: Pick<PG.ColumnAccessor<typeof UptimeMonitors.columns>, "configJson" | "headersCiphertext">,
) => PG.sql(PG.int4)`hashtext(${$.configJson}::text || coalesce(${$.headersCiphertext}, ''))`

/** recordChecks' read: decoded columns are typed scalars, the rest are decoded per row. */
export const selectCheckStates = () =>
	PG.from(UptimeMonitors, "m")
		.innerJoin(UptimeMonitorStates, "s", (m, s) => m.id.eq(s.monitorId).and(m.orgId.eq(s.orgId)))
		.select(($) => ({
			id: $.id,
			orgId: $.orgId,
			kind: PG.undecoded($.kind),
			failuresToDown: $.failuresToDown,
			status: PG.undecoded($.s.status),
			consecutiveFailures: $.s.consecutiveFailures,
			consecutiveSuccesses: $.s.consecutiveSuccesses,
			statusChangedAt: $.s.statusChangedAt,
			lastCheckJson: PG.undecoded($.s.lastCheckJson),
			recentJson: PG.undecoded($.s.recentJson),
			stateUpdatedAt: $.s.updatedAt,
			targetRevision: probeRevision($),
		}))

const StoredCheckState = Schema.Struct({
	kind: UptimeMonitorKind,
	status: UptimeMonitorStatus,
	lastCheckJson: Schema.NullOr(UptimeCheckDetail),
	recentJson: Schema.Array(UptimeRecentCheck),
})
export const decodeStoredCheckState = Schema.decodeUnknownEffect(StoredCheckState)

/** A monitor's state as a batch of checks folds into it. */
export interface CheckStateRow {
	readonly id: UptimeMonitorId
	readonly orgId: OrgId
	readonly kind: UptimeMonitorKind
	readonly failuresToDown: number
	readonly status: UptimeMonitorStatus
	readonly consecutiveFailures: number
	readonly consecutiveSuccesses: number
	readonly statusChangedAt: number | null
	readonly lastCheckJson: UptimeCheckDetail | null
	readonly recentJson: ReadonlyArray<UptimeRecentCheck>
	readonly stateUpdatedAt: number
	/** `probeRevision` of the current settings: a check that echoes another one probed an old target. */
	readonly targetRevision: number
}

export interface FoldedChecks {
	readonly snapshot: UptimeMonitorStateSnapshot
	readonly statusChangedAt: number | null
	readonly recent: ReadonlyArray<UptimeRecentCheck>
	readonly daily: ReadonlyArray<UptimeDailyCount>
}

/** Applies one monitor's reports in time order, as one write per report would have. */
export const foldReports = (row: CheckStateRow, reports: ReadonlyArray<UptimeCheckReport>): FoldedChecks =>
	Arr.reduce<UptimeCheckReport, FoldedChecks>(
		reports,
		{
			snapshot: {
				status: row.status,
				consecutiveFailures: row.consecutiveFailures,
				consecutiveSuccesses: row.consecutiveSuccesses,
			},
			statusChangedAt: row.statusChangedAt,
			recent: row.recentJson,
			daily: [],
		},
		(acc, report) => {
			const snapshot = applyUptimeCheck(acc.snapshot, report.ok, row.failuresToDown)
			return {
				snapshot,
				statusChangedAt:
					snapshot.status === acc.snapshot.status ? acc.statusChangedAt : report.checkedAt,
				recent: appendRecentCheck(acc.recent, {
					at: report.checkedAt,
					ok: report.ok,
					durationMs: report.durationMs,
				}),
				daily: countCheck(acc.daily, {
					at: report.checkedAt,
					ok: report.ok,
					down: snapshot.status === "down",
				}),
			}
		},
	)

/** The origin an HTTPS check's certificate comes from; null for anything else. */
export const certificateOrigin = (config: UptimeMonitorConfig): string | null => {
	const target =
		config._tag === "http" ? config.url : config._tag === "multistep" ? config.steps[0]?.url : undefined
	if (target === undefined) return null
	const url = Option.liftThrowable(() => new URL(target))()
	return Option.match(url, {
		onNone: () => null,
		onSome: (parsed) => (parsed.protocol === "https:" ? parsed.origin : null),
	})
}

/**
 * Whether a report's check ran against settings edited since, by the revision it echoes. A start
 * time cannot tell: the scraper may still run a target it cached before the edit. A report without
 * a revision (from a scraper or API that predates it) counts, but sets no certificate.
 */
export const probedReplacedTarget = (report: UptimeCheckReport, targetRevision: number): boolean =>
	report.targetRevision !== undefined && report.targetRevision !== targetRevision

/**
 * `detail` with the certificate `previous` held: a check that names no revision may have probed an
 * old target, so it neither sets nor clears the certificate.
 */
export const keepCertificate = (
	detail: UptimeCheckDetail,
	previous: UptimeCheckDetail | null,
): UptimeCheckDetail => {
	const { certificate: _ignored, ...rest } = detail
	return previous?.certificate === undefined ? rest : { ...rest, certificate: previous.certificate }
}

/** Drops the stored certificate from a monitor's last check, keeping the rest of it. */
export const forgetCertificate = (db: MapleDb, orgId: OrgId, monitorId: UptimeMonitorId) =>
	db.execute(
		Orm.sql`UPDATE uptime_monitor_states SET last_check_json = last_check_json - 'certificate'
			WHERE org_id = ${orgId} AND monitor_id = ${monitorId} AND last_check_json -> 'certificate' IS NOT NULL`,
	)

/**
 * The stored detail of a monitor's newest check. A failed check that read no certificate (an
 * expired one fails the handshake) keeps the previous one, so its expiry stays in view.
 */
export const toCheckDetail = (
	report: UptimeCheckReport,
	previous: UptimeCheckDetail | null,
): UptimeCheckDetail => {
	const certificate = report.certificate ?? (report.ok ? undefined : previous?.certificate)
	return {
		at: report.checkedAt,
		ok: report.ok,
		durationMs: report.durationMs,
		statusCode: report.statusCode,
		error: report.error === null ? null : capCheckError(report.error),
		traceId: report.traceId,
		...Option.match(Option.fromUndefinedOr(certificate), {
			onNone: () => undefined,
			onSome: (certificate) => ({ certificate }),
		}),
	}
}

export const toMonitorRecord = (
	row: MonitorWithStateRow,
	apiBaseUrl: string,
	openHeaders: (
		row: { readonly orgId: OrgId; readonly id: UptimeMonitorId } & StoredUptimeHeaders,
		config: UptimeMonitorConfig,
	) => Effect.Effect<UptimeMonitorConfig, UptimeMonitorPersistenceError>,
) =>
	Effect.all({
		intervalSeconds: decodeInterval(row.intervalSeconds),
		destinationIds: decodeDestinationIds(row.destinationIdsJson ?? []),
	}).pipe(
		Effect.mapError(
			(error) =>
				new UptimeMonitorPersistenceError({
					message: `Stored interval or destinations of uptime monitor ${row.id} are invalid`,
					cause: error,
				}),
		),
		Effect.zip(openHeaders(row, row.configJson)),
		Effect.map(([{ intervalSeconds, destinationIds }, config]): UptimeMonitorRecord => ({
			id: row.id,
			orgId: row.orgId,
			name: row.name,
			kind: row.kind,
			config,
			intervalSeconds,
			failuresToDown: row.failuresToDown,
			serviceName: row.serviceName,
			enabled: row.enabled,
			destinationIds,
			alertRuleId: row.alertRuleId,
			heartbeatUrl: row.heartbeatToken === null ? null : `${apiBaseUrl}/hb/${row.heartbeatToken}`,
			state: {
				status: row.status,
				consecutiveFailures: row.consecutiveFailures,
				consecutiveSuccesses: row.consecutiveSuccesses,
				statusChangedAt: row.statusChangedAt,
				lastCheck: row.lastCheckJson,
				recent: row.recentJson,
				lastPingAt: row.lastPingAt,
			},
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		})),
	)
