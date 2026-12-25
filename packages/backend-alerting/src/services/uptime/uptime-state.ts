// What the uptime services share about a monitor's state row: its persistence error, and the
// write a single duration-less check (a heartbeat ping, or a heartbeat found overdue) makes.

import type { MapleDb } from "@maple/db/client"
import { UptimeMonitorPersistenceError } from "@maple/domain/http"
import type { OrgId, UptimeMonitorId, UptimeMonitorStatus } from "@maple/primitives"
import {
	appendRecentCheck,
	heartbeatDeadline,
	type UptimeMonitorConfig,
	type UptimeRecentCheck,
} from "@maple/domain/uptime"
import { Number as Num, Effect, Option } from "effect"
import { bumpPagesForMonitors } from "@maple/backend-alerting/status-pages/outbox"
import { countOne, upsertDailyCounts } from "./uptime-daily"

/** `unknown -> UptimeMonitorPersistenceError`, keeping the raw cause. */
export const toUptimePersistenceError = (error: unknown) =>
	new UptimeMonitorPersistenceError({
		message: error instanceof Error ? error.message : "Uptime monitor persistence failed",
		cause: error,
	})

interface StateBefore {
	readonly status: UptimeMonitorStatus
	readonly consecutiveFailures: number
	readonly consecutiveSuccesses: number
	readonly statusChangedAt: number | null
	readonly recentJson: ReadonlyArray<UptimeRecentCheck>
}

/** When a heartbeat's wait began: its last ping, or creation or resume for a `pending` one. */
export const heartbeatWaitingSince = (monitor: {
	readonly status: UptimeMonitorStatus
	readonly statusChangedAt: number | null
	readonly lastPingAt: number | null
	readonly createdAt: number
}): number =>
	monitor.status === "pending"
		? Num.ReducerMax.combineAll([
				monitor.lastPingAt ?? 0,
				monitor.statusChangedAt ?? 0,
				monitor.createdAt,
			])
		: (monitor.lastPingAt ?? monitor.createdAt)

/**
 * Whether a heartbeat waits afresh after its schedule or grace changed. A deadline that moved closer
 * was never this job's, and a missed ping the new schedule does not expect yet is no miss. A job
 * that reported its own failure stays down.
 */
export const restartsHeartbeatWait = (
	monitor: Parameters<typeof heartbeatWaitingSince>[0] & {
		readonly config: UptimeMonitorConfig
		readonly lastCheckAt: number | null
	},
	config: UptimeMonitorConfig,
	nowMs: number,
): boolean => {
	if (monitor.config._tag !== "heartbeat" || config._tag !== "heartbeat") return false
	if (monitor.status === "paused") return false
	const since = heartbeatWaitingSince(monitor)
	const deadline = heartbeatDeadline(config, since)
	if (monitor.status === "down")
		return monitor.lastCheckAt !== monitor.lastPingAt && Option.exists(deadline, (at) => at > nowMs)
	return Option.exists(
		Option.all([heartbeatDeadline(monitor.config, since), deadline]),
		([before, after]) => after < before,
	)
}

/** The state fields one check without a duration writes over `before`. */
export const heartbeatCheckState = (before: StateBefore, at: number, ok: boolean, error: string | null) => {
	const status: UptimeMonitorStatus = ok ? "up" : "down"
	return {
		status,
		consecutiveFailures: ok ? 0 : Num.increment(before.consecutiveFailures),
		consecutiveSuccesses: ok ? Num.increment(before.consecutiveSuccesses) : 0,
		statusChangedAt: status === before.status ? before.statusChangedAt : at,
		lastCheckJson: { at, ok, durationMs: null, statusCode: null, error, traceId: null },
		recentJson: appendRecentCheck(before.recentJson, { at, ok, durationMs: null }),
		updatedAt: at,
	}
}

/** In the state write's transaction, once it landed: the check counts on its day, and a flip republishes pages. */
export const recordHeartbeatCheck = (
	db: MapleDb,
	orgId: OrgId,
	monitorId: UptimeMonitorId,
	before: UptimeMonitorStatus,
	check: { readonly at: number; readonly ok: boolean },
) =>
	Effect.gen(function* () {
		const after: UptimeMonitorStatus = check.ok ? "up" : "down"
		yield* upsertDailyCounts(db, [
			{ monitorId, orgId, count: countOne({ at: check.at, ok: check.ok, down: after === "down" }) },
		])
		if (after !== before) yield* bumpPagesForMonitors(db, orgId, [monitorId])
	})
