import { describe, it } from "@effect/vitest"
import { deepStrictEqual, notStrictEqual, strictEqual, throws } from "node:assert"
import { randomUUID } from "node:crypto"
import {
	normalizeType,
	planHourShards,
	COMPLEX_DIGEST_ALGORITHM,
	multisetDigestSql,
	type ExportSettings,
} from "@maple/local-server/archives/export"
import { parseArchiveGenerationManifest } from "@maple/local-server/archives/manifest"
import { CHDB_VERSION, MAPLE_VERSION } from "@maple/local-server/version"
import { SCHEMA_FINGERPRINT } from "@maple/local-server/schema-identity"
import { Effect, Array as Arr, String as Str } from "effect"

// Pure-logic tests for the round-5 fixes. The end-to-end adversarial coverage
// (column swap, row reassociation, byte refinement, timezone, recovery) lives
// in apps/cli/test/probes/ and the matrix in archive-adversarial-matrix.md.

const settings = (overrides: Partial<ExportSettings> = {}): ExportSettings => ({
	writerThreads: 1,
	rowGroupRows: 10_000,
	maxShardRows: 500_000,
	maxShardBytes: 256 * 1024 * 1024,
	...overrides,
})

describe("bounded multiset digest", () => {
	it("uses fixed-size aggregate state instead of materializing every row", () => {
		const sql = multisetDigestSql([{ name: "Body", type: "String" }], "logs")
		strictEqual(Str.includes("groupArray")(sql), false)
		strictEqual(Str.includes("sumWithOverflow")(sql), true)
		strictEqual(Str.includes("groupBitXor")(sql), true)
	})
})

describe("schema normalizeType (measured chDB Parquet mapping)", () => {
	it("does NOT collapse parameterized array element types", () => {
		notStrictEqual(normalizeType("Array(UInt64)"), normalizeType("Array(String)"))
	})

	it("applies the measured LowCardinality/DateTime/DateTime64/Map transforms", () => {
		deepStrictEqual(normalizeType("LowCardinality(String)"), "String")
		deepStrictEqual(normalizeType("LowCardinality(LowCardinality(String))"), "String")
		deepStrictEqual(normalizeType("Map(LowCardinality(String), String)"), "Map(String, String)")
		deepStrictEqual(normalizeType("DateTime"), "DateTime64(3, 'UTC')")
		deepStrictEqual(normalizeType("DateTime64(9)"), "DateTime64(9, 'UTC')")
		deepStrictEqual(normalizeType("Array(DateTime64(9))"), "Array(DateTime64(9, 'UTC'))")
		deepStrictEqual(
			normalizeType("Array(Map(LowCardinality(String), String))"),
			"Array(Map(String, String))",
		)
		deepStrictEqual(normalizeType("Nullable(Float64)"), "Nullable(Float64)")
	})

	it("leaves simple leaf types untouched", () => {
		for (const t of ["String", "UInt8", "UInt64", "Int32", "Float64", "Bool"]) {
			deepStrictEqual(normalizeType(t), t)
		}
	})
})

describe("planHourShards — per-part physical offset ranges (no ORDER BY)", () => {
	it("splits a part's offset domain into maxShardRows-width half-open ranges", () => {
		// One part, offset domain [0, 1199], maxShardRows 500 -> 3 ranges.
		const parts = [{ part: "p1", offsetMin: 0, offsetMax: 1199, matchingRows: 1200 }]
		const plans = planHourShards(12, parts, settings({ maxShardRows: 500 }))
		deepStrictEqual(plans.length, 3)
		// Half-open ranges covering [0, 1200): [0,500),[500,1000),[1000,1200)
		deepStrictEqual(
			Arr.map(plans, (p) => [p.range.offsetLo, p.range.offsetHiExclusive]),
			[
				[0, 500],
				[500, 1000],
				[1000, 1200],
			],
		)
		deepStrictEqual(
			Arr.map(plans, (p) => p.range.part),
			["p1", "p1", "p1"],
		)
		// Each range's physical width <= maxShardRows.
		for (const p of plans) {
			if (p.range.offsetHiExclusive - p.range.offsetLo > 500) {
				throw new Error(`range exceeds maxShardRows: ${JSON.stringify(p.range)}`)
			}
		}
	})

	it("produces one range when the part fits in one shard", () => {
		const parts = [{ part: "p1", offsetMin: 0, offsetMax: 99, matchingRows: 100 }]
		const plans = planHourShards(12, parts, settings())
		deepStrictEqual(plans.length, 1)
		deepStrictEqual(
			[Arr.getUnsafe(plans, 0).range.offsetLo, Arr.getUnsafe(plans, 0).range.offsetHiExclusive],
			[0, 100],
		)
	})

	it("handles multiple parts, paging each independently", () => {
		const parts = [
			{ part: "a", offsetMin: 0, offsetMax: 999, matchingRows: 1000 },
			{ part: "b", offsetMin: 0, offsetMax: 499, matchingRows: 500 },
		]
		const plans = planHourShards(12, parts, settings({ maxShardRows: 500 }))
		// part a -> [0,500),[500,1000); part b -> [0,500)
		deepStrictEqual(
			Arr.map(plans, (p) => [p.range.part, p.range.offsetLo, p.range.offsetHiExclusive]),
			[
				["a", 0, 500],
				["a", 500, 1000],
				["b", 0, 500],
			],
		)
	})
})

// Build a minimal valid v2 manifest with one shard, for the time-evidence tests.
const nano = (iso: string): string => `${BigInt(Date.parse(iso)) * 1_000_000n}`
const manifestWith = (
	overrides: Record<string, unknown>,
	shardOverrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
	formatVersion: 3,
	generationId: randomUUID(),
	signal: "traces",
	rangeStart: "2026-06-29",
	rangeEndExclusive: "2026-06-30T00:00:00.000Z",
	checkpointId: randomUUID(),
	checkpointManifestFingerprint: "fp",
	createdAt: "2026-06-29T12:00:00.000Z",
	mapleVersion: MAPLE_VERSION,
	chdbVersion: CHDB_VERSION,
	schemaFingerprint: SCHEMA_FINGERPRINT,
	sourceRowCount: 1,
	archivedRowCount: 1,
	tuning: {
		writerThreads: 1,
		rowGroupRows: 10_000,
		maxShardRows: 500_000,
		maxShardBytes: 256 * 1024 * 1024,
		targetChunkBytes: 1024 * 1024 * 1024,
		minFreeSpaceReserve: 512 * 1024 * 1024,
	},
	tuningConfig: null,
	shards: [
		{
			name: "12-0000.parquet",
			rowCount: 1,
			minEventTimeUnixNano: nano("2026-06-29T12:00:00.000Z"),
			maxEventTimeUnixNano: nano("2026-06-29T12:30:00.000Z"),
			sha256: Str.repeat(64)("a"),
			bytes: 4096,
			columns: ["Timestamp"],
			complexDigest: "1:2:3:4",
			complexDigestAlgorithm: COMPLEX_DIGEST_ALGORITHM,
			...shardOverrides,
		},
	],
	...overrides,
})

describe("shard time evidence — UTC nanoseconds, host-timezone-independent (round 5)", () => {
	it("accepts a valid in-range shard bound", () => {
		const parsed = Effect.runSync(
			parseArchiveGenerationManifest(manifestWith({}), "traces", "2026-06-29"),
		)
		strictEqual(Arr.getUnsafe(parsed.shards, 0).minEventTimeUnixNano, nano("2026-06-29T12:00:00.000Z"))
	})

	it("accepts a valid 23:30 UTC late-day bound (the round-4 timezone defect)", () => {
		// Under any host timezone this must parse, because bounds are epoch nanos.
		const parsed = Effect.runSync(
			parseArchiveGenerationManifest(
				manifestWith(
					{},
					{
						minEventTimeUnixNano: nano("2026-06-29T23:30:00.000Z"),
						maxEventTimeUnixNano: nano("2026-06-29T23:30:00.000Z"),
					},
				),
				"traces",
				"2026-06-29",
			),
		)
		strictEqual(Arr.getUnsafe(parsed.shards, 0).maxEventTimeUnixNano, nano("2026-06-29T23:30:00.000Z"))
	})

	it("rejects an out-of-range (2027) shard bound", () => {
		throws(
			() =>
				Effect.runSync(
					parseArchiveGenerationManifest(
						manifestWith(
							{},
							{
								minEventTimeUnixNano: nano("2027-01-01T00:00:00.000Z"),
								maxEventTimeUnixNano: nano("2027-01-01T00:00:00.000Z"),
							},
						),
						"traces",
						"2026-06-29",
					),
				),
			/outside sealed range/,
		)
	})

	it("rejects a shard reaching the exclusive range end (next midnight)", () => {
		throws(
			() =>
				Effect.runSync(
					parseArchiveGenerationManifest(
						manifestWith({}, { maxEventTimeUnixNano: nano("2026-06-30T00:00:00.000Z") }),
						"traces",
						"2026-06-29",
					),
				),
			/outside sealed range/,
		)
	})

	it("rejects a missing complexDigestAlgorithm (round 5 manifest field)", () => {
		const m = manifestWith({})
		delete Arr.getUnsafe(m.shards as Array<Record<string, unknown>>, 0).complexDigestAlgorithm
		throws(
			() => Effect.runSync(parseArchiveGenerationManifest(m, "traces", "2026-06-29")),
			/complexDigestAlgorithm/,
		)
	})

	it("rejects an unknown complexDigestAlgorithm fail-closed (round 5)", () => {
		// v2 made digest semantics versioned; an unknown algorithm must not be
		// silently re-interpreted (a v1 digest, a future v3, or a bogus string).
		throws(
			() =>
				Effect.runSync(
					parseArchiveGenerationManifest(
						manifestWith({}, { complexDigestAlgorithm: "bogus-digest" }),
						"traces",
						"2026-06-29",
					),
				),
			/invalid archive shard complexDigestAlgorithm: bogus-digest/,
		)
	})

	it("rejects a v1 manifest fail-closed (round 5 version bump)", () => {
		throws(
			() =>
				Effect.runSync(
					parseArchiveGenerationManifest(
						{ ...manifestWith({}), formatVersion: 1 },
						"traces",
						"2026-06-29",
					),
				),
			/unsupported archive manifest formatVersion 1/,
		)
	})
})
