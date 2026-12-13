// One health model for every source, read off its `sources` row. The gateway records when data
// arrives (`last_used_at`) and what it refused; an integration's poller reports each tick's outcome
// (`last_poll_*`, `disconnected_at`). A platform's policy says which of the two shows freshness.

import { Number as Num, Array as Arr, Option } from "effect"
import { AWS_STREAM_STALE_MS } from "./aws"
import type { SourcePlatform } from "@maple/primitives"

/** Worst first. */
export const SOURCE_HEALTH_STATUSES = [
	"disconnected",
	"failing",
	"stale",
	"paused",
	"pending",
	"healthy",
] as const
export type SourceHealthStatus = (typeof SOURCE_HEALTH_STATUSES)[number]

export interface SourceResourceCount {
	readonly total: number
	readonly unhealthy: number
}

export interface SourceHealthResult {
	readonly status: SourceHealthStatus
	/** When data last arrived, or the last successful poll; null when never. */
	readonly lastDataAt: number | null
	/**
	 * One line on what is wrong; null when nothing is. A healthy source can carry one: data arrives,
	 * but its integration reports a problem on the side (a revoked account, a dataset behind).
	 */
	readonly problem: string | null
	/** For a source that stands for several resources (zones, repos): how many are not healthy. */
	readonly resources?: SourceResourceCount
}

interface HealthPolicy {
	/** `data`: fresh while data arrives at the gateway. `poll`: fresh while the poller succeeds. */
	readonly freshness: "data" | "poll"
	readonly staleAfterMs: number
	/** False when the poll only checks access and reads no data, so it never counts as data. */
	readonly pollReadsData?: false
}

const MINUTE = 60_000
/** SDKs can go quiet overnight; a day without data is worth a look, not an alarm. */
const PUSH: HealthPolicy = { freshness: "data", staleAfterMs: Num.multiply(Num.multiply(24, 60), MINUTE) }

/** The alerting pollers tick every 5 minutes: six missed ticks is no longer a blip. */
const POLICIES = {
	opentelemetry: PUSH,
	nodejs: PUSH,
	python: PUSH,
	go: PUSH,
	java: PUSH,
	dotnet: PUSH,
	ruby: PUSH,
	php: PUSH,
	rust: PUSH,
	browser: PUSH,
	kubernetes: PUSH,
	docker: PUSH,
	host: PUSH,
	cloudflare_ai_gateway: PUSH,
	claude_code: PUSH,
	prometheus: { freshness: "poll", staleAfterMs: Num.multiply(10, MINUTE) },
	// Analytics are polled and Logpush pushes; a grant may only push. Both arrive at the gateway.
	cloudflare: { freshness: "data", staleAfterMs: Num.multiply(Num.multiply(24, 60), MINUTE) },
	railway: { freshness: "poll", staleAfterMs: Num.multiply(30, MINUTE) },
	// The drains push logs and traces; the poller only reads deployments and checks the drains.
	vercel: {
		freshness: "data",
		staleAfterMs: Num.multiply(Num.multiply(24, 60), MINUTE),
		pollReadsData: false,
	},
	// Log forwarding pushes, metrics are polled; a connector may only forward logs.
	gcp: { freshness: "data", staleAfterMs: Num.multiply(Num.multiply(24, 60), MINUTE) },
	// The inventory refreshes hourly; metrics arrive through the managed scrape.
	planetscale: { freshness: "poll", staleAfterMs: Num.multiply(Num.multiply(3, 60), MINUTE) },
	github: { freshness: "poll", staleAfterMs: Num.multiply(Num.multiply(24, 60), MINUTE) },
	// The metric stream delivers about every minute; the hourly role check reads no data.
	aws: { freshness: "data", staleAfterMs: AWS_STREAM_STALE_MS, pollReadsData: false },
	// Project discovery runs hourly; metrics (scrape) and logs (drains) arrive later phases.
	supabase: { freshness: "poll", staleAfterMs: Num.multiply(Num.multiply(3, 60), MINUTE) },
} satisfies Record<SourcePlatform, HealthPolicy>

/**
 * Refusals are recent when the gateway stamped one in the last 15 minutes. A source refused even
 * part of the time is failing (data is dropped); with no refusal for 15 minutes it clears itself.
 */
const REFUSAL_WINDOW_MS = Num.multiply(15, MINUTE)

/**
 * Data that reached the gateway this recently outranks what the poller says about itself: a revoked
 * account, one failed dataset or datasets the call budget has not reached yet are a note, not the status.
 */
const RECEIVING_WINDOW_MS = Num.multiply(15, MINUTE)

/** The `sources` columns health reads, timestamps in epoch ms. */
export interface SourceHealthInput {
	readonly platform: SourcePlatform
	/** As the gateway applies it: an expired token is rejected even while paused. */
	readonly status: "active" | "paused" | "expired"
	readonly lastUsedAt: number | null
	readonly lastRejectedAt: number | null
	readonly lastRejection: string | null
	readonly lastPollOkAt: number | null
	readonly lastPollError: string | null
	readonly disconnectedAt: number | null
	readonly pollResources: SourceResourceCount | null
	/** Why the integration reads nothing on purpose (a scrape target switched off), or undefined. */
	readonly turnedOff?: string
	/** Replaces the platform's window, for a source whose cadence is its own (a scrape interval). */
	readonly staleAfterMs?: number
	/** Why the integration's own record says it fails (a refused delivery), or undefined. */
	readonly failing?: string
	/** When the integration's own record last saw data arrive (an AWS delivery); counts like `lastUsedAt`. */
	readonly deliveredAt?: number
}

const latest = (a: number | null, b: number | null) =>
	a === null ? b : b === null ? a : Num.ReducerMax.combine(a, b)

const formatWindow = (ms: number) =>
	ms >= Num.multiply(60, MINUTE)
		? `${Num.round(Num.divideUnsafe(ms, Num.multiply(60, MINUTE)), 0)} hours`
		: `${Num.round(Num.divideUnsafe(ms, MINUTE), 0)} minutes`

export const sourceHealth = (input: SourceHealthInput, now: number): SourceHealthResult => {
	const source = { ...input, lastUsedAt: latest(input.lastUsedAt, input.deliveredAt ?? null) }
	const policy: HealthPolicy = POLICIES[source.platform]
	const lastDataAt =
		policy.pollReadsData === false ? source.lastUsedAt : latest(source.lastUsedAt, source.lastPollOkAt)
	const resources =
		source.pollResources !== null && source.pollResources.total >= 2 ? source.pollResources : undefined
	const result = (status: SourceHealthStatus, problem: string | null): SourceHealthResult =>
		resources === undefined ? { status, lastDataAt, problem } : { status, lastDataAt, problem, resources }

	const receiving =
		source.lastUsedAt !== null && Num.subtract(now, source.lastUsedAt) <= RECEIVING_WINDOW_MS
	const disconnected =
		source.disconnectedAt === null ? null : (source.lastPollError ?? "The integration is disconnected")

	if (source.status === "expired") return result("disconnected", "The token expired; senders get 401")
	if (disconnected !== null && !receiving) return result("disconnected", disconnected)
	if (source.status === "paused") return result("paused", "Data is dropped while paused")
	if (source.turnedOff !== undefined) return result("paused", source.turnedOff)
	if (source.lastRejectedAt !== null && Num.subtract(now, source.lastRejectedAt) <= REFUSAL_WINDOW_MS) {
		return result("failing", source.lastRejection ?? "The gateway refused its requests")
	}
	if (source.failing !== undefined) return result("failing", source.failing)
	const behind =
		resources !== undefined && resources.unhealthy > 0
			? `${resources.unhealthy} of ${resources.total} not up to date`
			: null
	if (!receiving) {
		if (source.lastPollError !== null) return result("failing", source.lastPollError)
		if (behind !== null) return result("stale", behind)
	}
	const freshAt = policy.freshness === "data" ? source.lastUsedAt : source.lastPollOkAt
	const staleAfterMs = source.staleAfterMs ?? policy.staleAfterMs
	if (freshAt === null) return result("pending", null)
	if (Num.subtract(now, freshAt) > staleAfterMs) {
		const what = policy.freshness === "data" ? "No data" : "No successful update"
		return result("stale", `${what} in the last ${formatWindow(staleAfterMs)}`)
	}
	return result("healthy", disconnected ?? source.lastPollError ?? behind)
}

/** Worst first, by `SOURCE_HEALTH_STATUSES`. */
export const worstSourceStatus = (statuses: ReadonlyArray<SourceHealthStatus>): SourceHealthStatus =>
	Option.getOrElse(
		Arr.findFirst(SOURCE_HEALTH_STATUSES, (status) => statuses.includes(status)),
		(): SourceHealthStatus => "healthy",
	)
