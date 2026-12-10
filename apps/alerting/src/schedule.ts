import { Array as Arr, Record as Rec } from "effect"

/**
 * The core observability schedule: latency-sensitive alert, error, escalation, anomaly,
 * maintenance-window and service-map-rollup lanes. Each cron fans out to independent lanes, and
 * each lane runs as its own placed invocation (`./tick-dispatch.ts`) with its own Postgres pool,
 * outbound slots and CPU budget. Kept free of the tick graph so the Worker shell can read it at
 * startup without importing `./scheduled`.
 *
 * Third-party integration pollers, syncs and digests live in `apps/pollers`.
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
 * A fire holds one outbound connection per concurrent hop, so every cron keeps
 * within the Workers limit of six simultaneous connections (`scheduled.test.ts` checks).
 */
export const ALERTING_SCHEDULE = {
	// `error` also runs fix verification, chained after it (see `./scheduled.ts`).
	// Under two periods, not one: the alert tick drains deliveries after it
	// evaluates, so a one-minute bound would starve the drain on a slow minute.
	// `alert_long_query` runs the raw SQL rules allowed a longer query (see `alertSchedulerLaneOf`).
	"* * * * *": {
		lanes: ["alert", "alert_long_query", "error", "escalation"],
		deadline: "110 seconds",
	},
	"*/5 * * * *": {
		lanes: ["anomaly"],
		deadline: "270 seconds",
	},
	// `maintenance_windows` writes the next 48 hours of maintenance occurrences as silences.
	"*/15 * * * *": {
		lanes: ["maintenance_windows"],
		deadline: "10 minutes",
	},
	"0 * * * *": {
		lanes: ["service_map_rollup"],
		deadline: "15 minutes",
	},
} as const satisfies Record<string, CronSchedule>

export type AlertingCron = keyof typeof ALERTING_SCHEDULE
export type TickLane = (typeof ALERTING_SCHEDULE)[AlertingCron]["lanes"][number]

const isAlertingCron = (cron: string): cron is AlertingCron =>
	Rec.has<string, unknown>(ALERTING_SCHEDULE, cron)

export const ALERTING_CRONS: ReadonlyArray<AlertingCron> = Arr.filter(
	Rec.keys(ALERTING_SCHEDULE),
	isAlertingCron,
)

/** `cron`'s schedule, or `undefined` for a cron this Worker does not know. */
export const scheduleFor = (cron: string): CronSchedule | undefined =>
	isAlertingCron(cron) ? ALERTING_SCHEDULE[cron] : undefined

export const isLaneOf = (cron: string, lane: string): lane is TickLane =>
	scheduleFor(cron)?.lanes.includes(lane) ?? false
