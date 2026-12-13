import { floor } from "@maple/math"
import { Number as Num, Array as Arr, Duration, Record as Rec } from "effect"

/**
 * The third-party integration poller, sync and digest schedule. Split out of `apps/alerting`
 * so slow or flaky external APIs stay isolated from latency-sensitive observability crons and
 * never require the `2-59/5` stagger workaround. Kept free of the tick graph so the Worker
 * shell can read it at startup without importing `./scheduled`.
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
 * `onFire` bounds concurrent self-hop dispatches to this cap so the 5-minute cron runs all
 * integration pollers on one clean schedule without exceeding the connection ceiling.
 */
export const MAX_CONCURRENT_HOPS = 6

export const POLLERS_SCHEDULE = {
	// `supabase_logs` reads each opted-in project's last minute (Supabase allows 10 queries a minute).
	"* * * * *": {
		lanes: ["supabase_logs"],
		deadline: "110 seconds",
	},
	// All 5-minute third-party integration pollers & syncs share one `*/5` cron, dispatched with
	// bounded concurrency (`MAX_CONCURRENT_HOPS`), eliminating the `2-59/5` stagger workaround.
	// `cost_sync` pulls cloud cost: a source's head once a day, its history a few months per tick.
	// `aws_security` pulls AWS security findings changed since each region's cursor.
	// `gcp_security` lists each security-enabled GCP connector's active Security Command Center findings.
	// `fleet` reads each Fleet server's activity feed after its cursor into the audit log.
	// `fleet_findings` syncs a server's policies and vulnerable software once its last sync is an hour old.
	"*/5 * * * *": {
		lanes: [
			// `gcp_security` performs complete-listing reconciliation without a per-feed lease, so it
			// sits in the immediate first wave (`< MAX_CONCURRENT_HOPS`) and every lane shares the
			// fire's wall-clock deadline (270 s < 300 s) to guarantee zero cross-fire overlap.
			"gcp_security",
			"cloudflare_analytics",
			"gcp_metrics",
			"planetscale",
			"railway_metrics",
			"pr_review_post_merge",
			"vercel",
			"cost_sync",
			"aws_security",
			"fleet",
			"fleet_findings",
		],
		deadline: "270 seconds",
	},
	// `supabase_insights` reads top queries every tick and advisors hourly (it tracks the hour itself).
	// `search_console` imports Google Search Console days; a property re-imports its head every 6 hours
	// and walks its backfill one chunk per tick.
	// `session_checks` writes finished agent sessions' checks as evaluation scores (`llmEvals` orgs).
	"*/15 * * * *": {
		lanes: ["digest", "supabase_insights", "search_console", "session_checks"],
		deadline: "10 minutes",
	},
	// `secret_reseal` moves stored credentials onto the current key (docs/secret-encryption.md).
	// `first_data` stamps recent orgs whose first telemetry has landed (emits `first_data_received`).
	"0 * * * *": {
		lanes: ["supabase_discovery", "aws_connections", "secret_reseal", "first_data"],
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
	return Num.ReducerMax.combine(0, Num.ReducerMin.combine(maxMs, floor(requestedMs)))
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
	return Num.ReducerMax.combine(0, Num.ReducerMin.combine(maxMs, floor(Num.subtract(maxMs, elapsedMs))))
}
