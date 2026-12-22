import { Array as Arr, Record as Rec } from "effect"

export type LaneDeadline = `${number} ${"seconds" | "minutes"}`

/**
 * The core observability schedule: latency-sensitive alert evaluation, error ingestion, status page
 * publishing, overdue outbox wakes, anomaly detection, maintenance-window materialization, service-map
 * rollups, and hourly cluster reconciliation.
 *
 * Per-item stateful lifecycles (error fix verification, status-page custom domains, alert flow run
 * wakes, per-destination alert deliveries, escalation member paging, issue escalations, and smart
 * alerts notifications) now run on Effect Cluster Workflows and Entities hosted by this Worker.
 */
interface CronSchedule {
	readonly lanes: ReadonlyArray<string>
	/**
	 * Wall-clock bound on one lane. A lane past it is interrupted and its pool
	 * closed; claims, leases and cursors leave the rest for the next fire.
	 */
	readonly deadline: LaneDeadline
	/** Lanes bounded tighter than the cron's own deadline. */
	readonly laneDeadlines?: Readonly<Record<string, LaneDeadline>>
}

/**
 * A fire holds one outbound connection per concurrent hop, so every cron keeps
 * within the Workers limit of six simultaneous connections (`scheduled.test.ts` checks).
 * The minute fire holds five, which leaves one spare. A placed lane has its own six.
 */
export const ALERTING_SCHEDULE = {
	// `ai_outbox_wake` recovers work apps/ai wrote but cannot wake. It is first because lanes the hop
	// cannot place run inline in this order, and its deadline ends a sweep before the next fire.
	// `alert_long_query` runs the raw SQL rules allowed a longer query (see `alertSchedulerLaneOf`).
	"* * * * *": {
		lanes: ["ai_outbox_wake", "alert", "alert_long_query", "error", "status_pages"],
		deadline: "110 seconds",
		laneDeadlines: { ai_outbox_wake: "50 seconds" },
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
	// `cluster_reconcile` idempotently seeds any pre-existing/orphaned rows onto Effect Cluster,
	// then settles the orgs Maple AI Alerts no longer scores.
	"0 * * * *": {
		lanes: ["service_map_rollup", "cluster_reconcile"],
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

/** `lane`'s own deadline where it has one, otherwise its cron's. */
export const deadlineFor = (schedule: CronSchedule, lane: TickLane): LaneDeadline =>
	schedule.laneDeadlines?.[lane] ?? schedule.deadline
