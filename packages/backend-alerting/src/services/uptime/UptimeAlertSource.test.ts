import { assert, describe, it } from "@effect/vitest"
import type { HeartbeatWatch, ProbeWatch } from "./UptimeAlertSource"
import { isHeartbeatOverdue, isProbeStale } from "./UptimeAlertSource"
import { restartsHeartbeatWait } from "./uptime-state"

const at = (iso: string) => Date.parse(iso)

// Every day at 09:00 in New York, which is 13:00 UTC in July (EDT).
const nineAmNewYork = (overrides: Partial<HeartbeatWatch> = {}): HeartbeatWatch => ({
	config: {
		_tag: "heartbeat",
		schedule: { _tag: "cron", expression: "0 9 * * *", timezone: "America/New_York" },
		graceSeconds: 300,
	},
	enabled: true,
	status: "up",
	statusChangedAt: null,
	lastPingAt: at("2026-07-15T13:00:00Z"),
	createdAt: at("2026-07-01T00:00:00Z"),
	...overrides,
})

it("isHeartbeatOverdue", () => {
	// waits for the next run in the schedule's own time zone plus the grace
	// 09:00 UTC has passed, but 09:00 in New York has not: not overdue.
	assert.isFalse(isHeartbeatOverdue(nineAmNewYork(), at("2026-07-16T10:00:00Z")))
	// Next run 13:00 UTC, grace until 13:05.
	assert.isFalse(isHeartbeatOverdue(nineAmNewYork(), at("2026-07-16T13:04:00Z")))
	assert.isTrue(isHeartbeatOverdue(nineAmNewYork(), at("2026-07-16T13:06:00Z")))

	// gives a resumed heartbeat a full period from the resume
	const resumed = nineAmNewYork({
		status: "pending",
		lastPingAt: at("2026-07-01T13:00:00Z"),
		statusChangedAt: at("2026-07-20T14:00:00Z"),
	})
	assert.isFalse(isHeartbeatOverdue(resumed, at("2026-07-21T12:00:00Z")))
	assert.isTrue(isHeartbeatOverdue(resumed, at("2026-07-21T13:06:00Z")))
})

describe("restartsHeartbeatWait", () => {
	const every = (seconds: number, graceSeconds = 300) =>
		({ _tag: "heartbeat", schedule: { _tag: "interval", seconds }, graceSeconds }) as const
	const now = at("2026-07-15T15:00:00Z")
	const pinged = at("2026-07-15T02:00:00Z")
	const daily = {
		config: every(86_400),
		status: "up",
		statusChangedAt: null,
		lastPingAt: pinged,
		lastCheckAt: pinged,
		createdAt: at("2026-07-01T00:00:00Z"),
	} as const

	it("restarts the wait when the deadline moves closer, and keeps a good ping otherwise", () => {
		assert.isTrue(restartsHeartbeatWait(daily, every(3600), now))
		assert.isFalse(restartsHeartbeatWait(daily, every(604_800), now))
		assert.isFalse(restartsHeartbeatWait(daily, every(86_400, 600), now))
		assert.isFalse(restartsHeartbeatWait(daily, daily.config, now))
	})

	it("clears a miss the new schedule does not expect yet, never a failure the job reported", () => {
		const missed = {
			...daily,
			status: "down",
			lastPingAt: at("2026-07-13T02:00:00Z"),
			lastCheckAt: at("2026-07-14T02:06:00Z"),
		} as const
		assert.isTrue(restartsHeartbeatWait(missed, every(604_800), now))
		assert.isFalse(restartsHeartbeatWait(missed, every(90_000), now))
		const reported = { ...missed, lastCheckAt: missed.lastPingAt }
		assert.isFalse(restartsHeartbeatWait(reported, every(604_800), now))
	})
})

const httpProbe = (overrides: Partial<ProbeWatch> = {}): ProbeWatch => ({
	config: {
		_tag: "http",
		url: "https://checkout.example.com/health",
		method: "GET",
		headers: {},
		assertions: [],
		timeoutMs: 5000,
	},
	intervalSeconds: 60,
	enabled: true,
	status: "up",
	statusChangedAt: null,
	lastCheckJson: { at: at("2026-07-15T13:00:00Z") },
	createdAt: at("2026-07-01T00:00:00Z"),
	...overrides,
})

describe("isProbeStale", () => {
	it("waits from the resume for a pending probe, and from creation for one never checked", () => {
		const resumed = httpProbe({ status: "pending", statusChangedAt: at("2026-07-20T14:00:00Z") })
		assert.isFalse(isProbeStale(resumed, at("2026-07-20T14:04:00Z")))
		assert.isTrue(isProbeStale(resumed, at("2026-07-20T14:06:00Z")))
		const fresh = httpProbe({ status: "pending", lastCheckJson: null })
		assert.isFalse(isProbeStale(fresh, at("2026-07-01T00:04:00Z")))
		assert.isTrue(isProbeStale(fresh, at("2026-07-01T00:06:00Z")))
	})
})
