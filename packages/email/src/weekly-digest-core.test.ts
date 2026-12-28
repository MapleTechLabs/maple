import { describe, expect, it } from "vitest"
import {
	computeDelta,
	deriveDigestStatus,
	DELTA_MIN_BASE,
	fmtDeltaAbs,
	fmtDeltaLabel,
	fmtScopeLabel,
	type Delta,
	type DigestService,
	type WeeklyDigestProps,
} from "./weekly-digest-core"
import {
	criticalDigestProps,
	healthyDigestProps,
	multiEnvDigestProps,
	scopedDigestProps,
	watchDigestProps,
} from "./samples"
import { String as Str } from "effect"

const pct = (value: number): Delta => ({ kind: "pct", value })

it("computeDelta", () => {
	// reports a first-ever week as new rather than +100%
	// The old `prev === 0 ? 100 : …` rule meant an org's very first digest
	// showed "↑ 100.0%" on every card.
	expect.soft(computeDelta(1_000, 0)).toEqual({ kind: "new" })

	// reports a service that went silent as gone
	expect.soft(computeDelta(0, 5_000)).toEqual({ kind: "gone" })

	// is none when both windows are empty
	expect.soft(computeDelta(0, 0)).toEqual({ kind: "none" })

	// suppresses percentages off a base below the significance floor
	// 3 → 1,400 is a true +46,566% and a useless thing to put in an email.
	expect.soft(computeDelta(1_400, 3)).toEqual({ kind: "none" })
	expect.soft(computeDelta(1_400, DELTA_MIN_BASE.count)).toEqual({ kind: "pct", value: 1_300 })

	// scales the floor per unit
	expect.soft(computeDelta(2_000_000, 500_000, "bytes")).toEqual({ kind: "none" })
	expect.soft(computeDelta(2_000_000, 1_000_000, "bytes")).toEqual({ kind: "pct", value: 100 })
	expect.soft(computeDelta(200, 100, "ms")).toEqual({ kind: "pct", value: 100 })

	// is none rather than Infinity for non-finite inputs
	expect.soft(computeDelta(Number.NaN, 100)).toEqual({ kind: "none" })
	expect.soft(computeDelta(100, Number.POSITIVE_INFINITY)).toEqual({ kind: "none" })

	// computes an ordinary week-over-week percentage
	expect.soft(computeDelta(110, 100)).toEqual({ kind: "pct", value: 10 })
})

describe("fmtDeltaAbs", () => {
	it("clamps runaway percentages instead of printing five figures", () => {
		expect(fmtDeltaAbs(45_000)).toBe(">999%")
		expect(fmtDeltaAbs(-45_000)).toBe(">999%")
		expect(fmtDeltaAbs(12.34)).toBe("12.3%")
	})
})

describe("fmtDeltaLabel", () => {
	it("renders each delta kind as prose", () => {
		expect(fmtDeltaLabel(pct(12.3))).toBe("↑ 12.3%")
		expect(fmtDeltaLabel(pct(-12.3))).toBe("↓ 12.3%")
		expect(fmtDeltaLabel({ kind: "new" })).toBe("new")
		expect(fmtDeltaLabel({ kind: "gone" })).toBe("gone")
		expect(fmtDeltaLabel({ kind: "none" })).toBe("—")
	})
})

it("fmtScopeLabel", () => {
	// is null for a whole-org digest
	expect.soft(fmtScopeLabel({ environments: [], namespaces: [] })).toBeNull()

	// names namespaces before environments, and empty as unspecified
	expect
		.soft(fmtScopeLabel({ environments: ["production"], namespaces: ["commerce"] }))
		.toBe("commerce · production")
	expect.soft(fmtScopeLabel({ environments: [""], namespaces: [] })).toBe("unspecified")
})

const service = (over: Partial<DigestService>): DigestService => ({
	name: "svc",
	environment: "production",
	namespace: "",
	requests: 1_000,
	errorRate: 0,
	p95Ms: 100,
	requestsDelta: { kind: "none" },
	...over,
})

const props = (over: Partial<WeeklyDigestProps>): WeeklyDigestProps => ({
	...healthyDigestProps,
	services: [],
	environmentGroups: [],
	breakdown: { environments: [], namespaces: [] },
	summary: {
		requests: { value: 100_000, delta: { kind: "none" } },
		errors: { value: 0, delta: { kind: "none" } },
		p95Latency: { valueMs: 100, delta: { kind: "none" } },
		dataVolume: { valueBytes: 1_000, delta: { kind: "none" } },
	},
	...over,
})

it("deriveDigestStatus", () => {
	// keeps the three sample variants on their intended levels
	expect.soft(deriveDigestStatus(healthyDigestProps).level).toBe("healthy")
	expect.soft(deriveDigestStatus(multiEnvDigestProps).level).toBe("healthy")
	expect.soft(deriveDigestStatus(scopedDigestProps).level).toBe("watch")

	{
		// does not escalate on a non-percentage errors delta
		// `>= 25` used to be evaluated against a raw number where 100 meant "no
		// data last week", which escalated a quiet org to WATCH on its first send.
		const status = deriveDigestStatus(
			props({
				summary: {
					requests: { value: 100_000, delta: { kind: "new" } },
					errors: { value: 10, delta: { kind: "new" } },
					p95Latency: { valueMs: 100, delta: { kind: "new" } },
					dataVolume: { valueBytes: 1_000, delta: { kind: "new" } },
				},
			}),
		)
		expect.soft(status.level).toBe("healthy")
	}
	{
		// names the environment in the biggest mover when the org runs several
		const status = deriveDigestStatus(
			props({
				services: [
					service({ name: "api", environment: "production", requestsDelta: pct(3) }),
					service({ name: "api", environment: "staging", requestsDelta: pct(-42) }),
				],
			}),
		)
		expect.soft(status.biggestMover).toBe("api (staging) traffic down 42.0% WoW")
	}
	{
		// leaves the environment out when there is only one
		const status = deriveDigestStatus(
			props({
				services: [service({ name: "api", environment: "production", requestsDelta: pct(-42) })],
			}),
		)
		expect.soft(status.biggestMover).toBe("api traffic down 42.0% WoW")
	}
	{
		// ignores unquantified deltas when ranking the biggest mover
		// A `new` service has no magnitude to rank by; the real swing must win.
		const status = deriveDigestStatus(
			props({
				services: [
					service({ name: "fresh", requestsDelta: { kind: "new" } }),
					service({ name: "swinger", requestsDelta: pct(-30) }),
				],
			}),
		)
		expect.soft(status.biggestMover).toBe("swinger traffic down 30.0% WoW")
	}
	{
		// carries the scope into the subject so two scoped digests differ
		const scoped = deriveDigestStatus(
			props({ scope: { environments: ["production"], namespaces: ["commerce"] } }),
		)
		const unscoped = deriveDigestStatus(props({}))
		expect.soft(scoped.subject).toContain("[commerce · production]")
		expect.soft(unscoped.subject).not.toContain("[")
		expect.soft(scoped.subject).not.toBe(unscoped.subject)
	}
	{
		// leads the subject with the org name and names the email
		const { subject } = deriveDigestStatus(healthyDigestProps)
		expect.soft(Str.startsWith(`${healthyDigestProps.orgName} · Weekly digest · `)(subject)).toBe(true)
		expect.soft(subject).not.toContain("—")
	}
	{
		// keeps emoji out of the subject and says the urgency in words
		const emoji = /\p{Extended_Pictographic}/u
		for (const props of [healthyDigestProps, watchDigestProps, criticalDigestProps]) {
			expect.soft(deriveDigestStatus(props).subject).not.toMatch(emoji)
		}
		expect.soft(deriveDigestStatus(watchDigestProps).subject).toContain("Heads up: error rate")
		expect.soft(deriveDigestStatus(criticalDigestProps).subject).toContain("Action needed: error rate")
	}
	{
		// names what raised the level when the overall error rate is low
		const quiet = props({}).summary
		const oneBadService = deriveDigestStatus(
			props({ services: [service({ name: "payments", errorRate: 45 })] }),
		)
		expect.soft(oneBadService.subject).toContain("Action needed: payments error rate 45")
		expect.soft(oneBadService.headline).toContain("payments error rate at 45")
		const slower = deriveDigestStatus(
			props({ summary: { ...quiet, p95Latency: { valueMs: 140, delta: pct(40) } } }),
		)
		expect.soft(slower.subject).toContain("Heads up: p95 latency up 40.0%")
		const moreErrors = deriveDigestStatus(
			props({ summary: { ...quiet, errors: { value: 13, delta: pct(30) } } }),
		)
		expect.soft(moreErrors.headline).toContain("errors up 30.0%")
	}
})

it("a week of logs and metrics without traces is not called quiet", () => {
	const quiet = props({}).summary
	const untraced = props({
		summary: { ...quiet, requests: { value: 0, delta: { kind: "none" } } },
		ingestion: { logs: 1_200_000, traces: 0, metrics: 5_000, totalBytes: 1_000, approximate: false },
	})
	const status = deriveDigestStatus(untraced)
	expect
		.soft(status.headline)
		.toBe("1.2M logs and 5.0K metrics arrived, but no traces, so there are no requests to report.")
	expect.soft(status.subject).toContain("Weekly digest · 1.2M logs and 5.0K metrics")

	const only = (logs: number, metrics: number) =>
		deriveDigestStatus({ ...untraced, ingestion: { ...untraced.ingestion, logs, metrics } }).headline
	expect.soft(only(1_200, 0)).toMatch(/^1\.2K logs arrived/)
	expect.soft(only(0, 5_000)).toMatch(/^5\.0K metrics arrived/)

	// Traces that hold no request still arrived.
	const childSpansOnly = { ...untraced, ingestion: { ...untraced.ingestion, traces: 900 } }
	expect.soft(deriveDigestStatus(childSpansOnly).headline).not.toContain("no traces")
})

it("one failed request does not make the week critical", () => {
	const status = deriveDigestStatus(
		props({
			services: [service({ name: "cron", requests: 1, errorRate: 100 }), service({ name: "api" })],
		}),
	)
	expect.soft(status.level).toBe("healthy")
	expect.soft(status.biggestMover).toBeNull()
})

it("a small service that keeps failing still sets the verdict", () => {
	const status = deriveDigestStatus(
		props({
			services: [service({ name: "billing", requests: 80, errorRate: 50 }), service({ name: "api" })],
		}),
	)
	expect.soft(status.level).toBe("critical")
	expect.soft(status.biggestMover).toContain("billing")
})

it("a week too small for a percentage states its errors instead of calling them flat", () => {
	const withErrors = (value: number) =>
		deriveDigestStatus({
			...healthyDigestProps,
			summary: { ...healthyDigestProps.summary, errors: { value, delta: computeDelta(value, 50) } },
		}).headline
	expect.soft(withErrors(1_200)).toContain("requests, 1.2K errors.")
	expect.soft(withErrors(1)).toContain("requests, 1 error.")
	expect
		.soft(
			deriveDigestStatus({
				...healthyDigestProps,
				summary: { ...healthyDigestProps.summary, errors: { value: 0, delta: { kind: "none" } } },
			}).headline,
		)
		.toContain("requests, no errors.")
})
