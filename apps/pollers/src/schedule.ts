import { Number as Num, Array as Arr, Duration, Record as Rec } from "effect"

/**
 * The pollers Worker's remaining periodic batch/sweep schedule.
 *
 * All per-site, per-source, per-connection, and per-review workloads (Search Console, Cost Sync,
 * Post-Merge PR Reviews, and all 13 third-party integration pollers) now run as Effect Cluster
 * Entities and Workflows with per-ID Durable Object alarms. Only pure periodic sweeps and an
 * hourly `cluster_reconcile` bootstrap pass remain on cron triggers.
 */
interface CronSchedule {
	readonly lanes: ReadonlyArray<string>
	/**
	 * Wall-clock bound on one lane. A lane past it is interrupted and its pool
	 * closed; claims, leases and cursors leave the rest for the next fire.
	 */
	readonly deadline: `${number} ${"seconds" | "minutes"}`
}

/**
 * Workers allow at most six simultaneous outbound connections per invocation.
 * `onFire` bounds concurrent self-hop dispatches to this cap.
 */
export const MAX_CONCURRENT_HOPS = 6

export const POLLERS_SCHEDULE = {
	// `first_data` stamps recent orgs whose first telemetry has landed; a new org is waiting on it.
	"*/5 * * * *": {
		lanes: ["first_data"],
		deadline: "4 minutes",
	},
	// `digest` runs weekly ops + web analytics email digests.
	// `session_checks` writes finished agent sessions' checks as evaluation scores (`llmEvals` orgs).
	// `warehouse_quarantine` counts the rows Tinybird refused in the last hour.
	"*/15 * * * *": {
		lanes: ["digest", "session_checks", "warehouse_quarantine"],
		deadline: "10 minutes",
	},
	// `secret_reseal` moves stored credentials onto the current key (docs/secret-encryption.md).
	// `security_overdue` sends the daily overdue finding notices. Its service acts during one whole UTC
	// hour, so a faster cron would retry failed notices more often.
	// `cluster_reconcile` reconciles provider cost sources and idempotently seeds any active
	// integration targets or waiting post-merge reviews into Effect Cluster.
	"0 * * * *": {
		lanes: ["secret_reseal", "security_overdue", "cluster_reconcile"],
		deadline: "15 minutes",
	},
} as const satisfies Record<string, CronSchedule>

export type PollersCron = keyof typeof POLLERS_SCHEDULE
export type PollerTickLane = (typeof POLLERS_SCHEDULE)[PollersCron]["lanes"][number]

const isPollersCron = (cron: string): cron is PollersCron => Rec.has<string, unknown>(POLLERS_SCHEDULE, cron)

export const POLLERS_CRONS: ReadonlyArray<PollersCron> = Arr.filter(Rec.keys(POLLERS_SCHEDULE), isPollersCron)

/** `cron`'s schedule, or `undefined` for a cron this Worker does not know. */
export const scheduleFor = (cron: string): CronSchedule | undefined =>
	isPollersCron(cron) ? POLLERS_SCHEDULE[cron] : undefined

export const isLaneOf = (cron: string, lane: string): lane is PollerTickLane =>
	scheduleFor(cron)?.lanes.includes(lane) ?? false

/** Wall-clock deadline in milliseconds for `cron`, or `0` for an unknown cron. */
export const deadlineMsFor = (cron: string): number => {
	const schedule = scheduleFor(cron)
	return schedule === undefined ? 0 : Duration.toMillis(Duration.fromInputUnsafe(schedule.deadline))
}

/**
 * Clamps an optional per-dispatch remaining budget to `[0, deadlineMsFor(cron)]` so a queued
 * lane can shrink to its fire's remaining budget without ever extending past the cron's ceiling.
 */
export const clampDeadlineMs = (cron: string, requestedMs: number | undefined): number => {
	const maxMs = deadlineMsFor(cron)
	if (requestedMs === undefined) return maxMs
	if (!Number.isFinite(requestedMs)) return 0
	return Num.ReducerMax.combine(0, Num.ReducerMin.combine(maxMs, Math.floor(requestedMs)))
}

/**
 * Milliseconds left in the current cron fire's shared wall-clock budget. Every lane in a fire
 * — including lanes queued behind `MAX_CONCURRENT_HOPS` — shares `fireStartedAtMs + deadline`,
 * preventing late-starting lanes from crossing into the next cron fire.
 */
export const remainingDeadlineMs = (cron: string, fireStartedAtMs: number, nowMs: number): number => {
	const maxMs = deadlineMsFor(cron)
	if (maxMs <= 0) return 0
	const elapsedMs = Num.ReducerMax.combine(0, Num.subtract(nowMs, fireStartedAtMs))
	return Num.ReducerMax.combine(
		0,
		Num.ReducerMin.combine(maxMs, Math.floor(Num.subtract(maxMs, elapsedMs))),
	)
}
