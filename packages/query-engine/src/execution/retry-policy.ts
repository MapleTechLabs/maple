import { WarehouseQueryError, WarehouseUpstreamError } from "@maple/domain/http/warehouse-errors"
import { Cause, Number as Num, Duration, Effect, Schedule, Schema } from "effect"
import type { QueryProfileName } from "../profiles"

// Only retry transient upstream failures (5xx, 408, rate-limit 429s, network blips). Non-transient
// errors (auth, config, schema_drift, query) re-fail immediately — there's nothing to
// recover from by trying again. Caps at 2 retries (3 attempts total) to bound worst-case
// tail latency: at concurrency=4 in the alerting tick, a fully-degraded warehouse can
// still let the tick finish within its 60s window.
// `Schedule.max` recurs only while every schedule does, so `recurs(2)` is the cap.
const MAX_TRANSIENT_RETRIES = 2
const TRANSIENT_RETRY_SCHEDULE = Schedule.max([
	Schedule.exponential("100 millis", 2.0),
	Schedule.recurs(MAX_TRANSIENT_RETRIES),
])

// A 429 naming a daily or quota limit ("daily request limit exceeded (1000/day)") cannot
// clear within the backoff, so retrying only adds latency. vCPU limits can clear and still retry.
const PLAN_LIMIT_429 = /\bdaily\b[^.]*\blimit\b|\/day\)|\bquota\b/i
const VCPU_429 = /\bvCPU\b/i

const isPlanLimit429 = (error: WarehouseUpstreamError) =>
	error.upstreamStatus === 429 && PLAN_LIMIT_429.test(error.message) && !VCPU_429.test(error.message)

const isTransientUpstreamError = (error: unknown): error is WarehouseUpstreamError =>
	Schema.is(WarehouseUpstreamError)(error) && !isPlanLimit429(error)

export const transientRetry = { schedule: TRANSIENT_RETRY_SCHEDULE, while: isTransientUpstreamError }

// Server limits may exclude queue time. Leave headroom for the queue and network.
const CLIENT_TIMEOUT_BUFFER_MS = 5_000
const MANAGED_QUERY_HARD_TIMEOUT_MS = 30_000
/** Backoff headroom above `(1 + MAX_TRANSIENT_RETRIES)` full attempt budgets. */
const RETRY_TOTAL_DEADLINE_SLACK_MS = 1_000

export const clientTimeoutMs = (
	profile: QueryProfileName | undefined,
	maxExecutionTimeS: number | undefined,
): number | undefined => {
	if (profile === "unbounded") return undefined
	return maxExecutionTimeS !== undefined
		? Num.sum(Num.multiply(maxExecutionTimeS, 1000), CLIENT_TIMEOUT_BUFFER_MS)
		: MANAGED_QUERY_HARD_TIMEOUT_MS
}

/** Each attempt gets its full budget. Client timeouts are terminal query errors. */
export const retryRead = <A, E, R>(
	attempt: Effect.Effect<A, E, R>,
	pipe: string,
	attemptMs: number | undefined,
	probe = false,
) => {
	if (attemptMs === undefined) return probe ? attempt : Effect.retry(attempt, transientRetry)

	const deadline = (ms: number, label: string) =>
		Effect.timeoutOrElse({
			duration: Duration.millis(ms),
			orElse: () =>
				Effect.fail(
					new WarehouseQueryError({
						message: `Warehouse query ${pipe} exceeded ${ms}ms ${label} timeout`,
						pipeName: pipe,
						cause: new Cause.TimeoutError(),
					}),
				),
		})
	const bounded = attempt.pipe(deadline(attemptMs, "client"))
	if (probe) return bounded
	return bounded.pipe(
		Effect.retry(transientRetry),
		deadline(
			Num.sum(
				Num.multiply(attemptMs, Num.sum(1, MAX_TRANSIENT_RETRIES)),
				RETRY_TOTAL_DEADLINE_SLACK_MS,
			),
			"total retry",
		),
	)
}
