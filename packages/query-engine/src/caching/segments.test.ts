import * as DateTime from "effect/DateTime"
import { describe, expect, it } from "@effect/vitest"
import { CACHE_VERSION, generateFingerprint, isBucketCacheSegmentData } from "./segments"
import { computeBucketSeconds } from "../datetime"

const orgId = "org_test"
const MIN = 60_000

describe("generateFingerprint", () => {
	it("is stable regardless of object key order", async () => {
		const a = await generateFingerprint("org", "all", { b: 1, a: 2, nested: { y: 1, x: 2 } }, 60)
		const b = await generateFingerprint("org", "all", { a: 2, b: 1, nested: { x: 2, y: 1 } }, 60)
		expect(a).toBe(b)
	})

	it("changes when bucketSeconds changes", async () => {
		const query = { source: "traces", kind: "timeseries" }
		const a = await generateFingerprint("org", "all", query, 60)
		const b = await generateFingerprint("org", "all", query, 300)
		expect(a).not.toBe(b)
	})

	it("changes with the data scope and holds within one", async () => {
		const query = { source: "traces", kind: "timeseries" }
		const all = await generateFingerprint(orgId, "all", query, 60)
		const checkout = await generateFingerprint(orgId, "ns:8.checkout", query, 60)
		expect(checkout).not.toBe(all)
		expect(await generateFingerprint(orgId, "ns:8.checkout", query, 60)).toBe(checkout)
	})

	it("changes when orgId changes", async () => {
		const query = { source: "traces", kind: "timeseries" }
		const a = await generateFingerprint("org-1", "all", query, 60)
		const b = await generateFingerprint("org-2", "all", query, 60)
		expect(a).not.toBe(b)
	})

	it("ignores undefined-valued keys so optional fields don't split the cache", async () => {
		const a = await generateFingerprint(orgId, "all", { source: "logs", limit: undefined }, 60)
		const b = await generateFingerprint(orgId, "all", { source: "logs" }, 60)
		expect(a).toBe(b)
	})

	it("is order-insensitive at every nesting depth", async () => {
		const a = await generateFingerprint(
			orgId,
			"all",
			{ kind: "timeseries", filters: { env: "prod", nested: { b: 1, a: 2 } }, source: "traces" },
			60,
		)
		const b = await generateFingerprint(
			orgId,
			"all",
			{ source: "traces", filters: { nested: { a: 2, b: 1 }, env: "prod" }, kind: "timeseries" },
			60,
		)
		expect(a).toBe(b)
	})

	// Array order IS meaningful (an ORDER BY list is not a set), so it must
	// stay part of the identity — a normalizer that sorted arrays would merge
	// two genuinely different queries onto one entry.
	it("distinguishes queries that differ only in array order", async () => {
		const a = await generateFingerprint(orgId, "all", { orderBy: ["a", "b"] }, 60)
		const b = await generateFingerprint(orgId, "all", { orderBy: ["b", "a"] }, 60)
		expect(a).not.toBe(b)
	})

	it("normalizes allowlisted set-like filter arrays without reordering groupBy keys", async () => {
		const a = await generateFingerprint(
			orgId,
			"all",
			{
				filters: {
					serviceNames: ["web", "api"],
					excludedServiceNames: ["worker", "cron"],
					groupByAttributeKeys: ["k1", "k2"],
				},
			},
			60,
		)
		const b = await generateFingerprint(
			orgId,
			"all",
			{
				filters: {
					serviceNames: ["api", "web", "api"],
					excludedServiceNames: ["cron", "worker"],
					groupByAttributeKeys: ["k1", "k2"],
				},
			},
			60,
		)
		const c = await generateFingerprint(
			orgId,
			"all",
			{
				filters: {
					serviceNames: ["api", "web"],
					excludedServiceNames: ["cron", "worker"],
					groupByAttributeKeys: ["k2", "k1"],
				},
			},
			60,
		)
		expect(a).toBe(b)
		expect(a).not.toBe(c)
	})
})

describe("computeBucketSeconds", () => {
	// bucketSeconds is part of the fingerprint, so an unstable step is an
	// unstable cache key. It depends only on the window's duration — this pins
	// that, so a future ladder change can't destabilize every key by accident.
	it("is constant for a fixed duration regardless of where the window sits", () => {
		const windowMs = 60 * MIN
		const base = 1_760_000_000_000
		const expected = computeBucketSeconds(base - windowMs, base)

		for (let tick = 0; tick < 600; tick++) {
			const endMs = base + tick * 1000
			expect(computeBucketSeconds(endMs - windowMs, endMs)).toBe(expected)
		}
	})

	it("still changes when the user zooms, so zoomed views get their own entries", () => {
		const base = 1_760_000_000_000
		const oneHour = computeBucketSeconds(base - 60 * MIN, base)
		const oneDay = computeBucketSeconds(base - 24 * 60 * MIN, base)
		expect(oneHour).not.toBe(oneDay)
	})
})

describe("segment validation", () => {
	const expected = {
		fingerprint: "key",
		bucketSeconds: 60,
		bucketMs: MIN,
		segmentStartMs: 0,
		segmentEndMs: 2 * MIN,
	}
	const point = { bucket: DateTime.formatIso(DateTime.makeUnsafe(0)), series: { count: 1 } }
	const bucket = { startMs: 0, endMs: MIN, fetchedAtMs: 3 * MIN, expiresAtMs: 4 * MIN, points: [point] }
	const segment = { ...expected, version: CACHE_VERSION, buckets: [bucket] }

	it("requires the versioned lifetime on every bucket, including empty ones", () => {
		expect(isBucketCacheSegmentData(segment, expected)).toBe(true)
		expect(isBucketCacheSegmentData({ ...segment, version: 2 }, expected)).toBe(false)
		for (const change of [
			{ fetchedAtMs: undefined },
			{ expiresAtMs: undefined },
			{ expiresAtMs: 3 * MIN },
		]) {
			expect(
				isBucketCacheSegmentData(
					{ ...segment, buckets: [{ ...bucket, ...change, points: [] }] },
					expected,
				),
			).toBe(false)
		}
	})

	it("rejects points outside their bucket and malformed series", () => {
		for (const change of [
			{ bucket: DateTime.formatIso(DateTime.makeUnsafe(-1)) },
			{ bucket: DateTime.formatIso(DateTime.makeUnsafe(MIN)) },
			{ bucket: "invalid" },
			{ series: [] },
			{ series: null },
			{ series: { count: "1" } },
			{ series: { count: null } },
			{ series: { count: Number.NaN } },
		]) {
			const invalid = { ...bucket, points: [{ ...point, ...change }] }
			expect(isBucketCacheSegmentData({ ...segment, buckets: [invalid] }, expected)).toBe(false)
		}
	})
})
