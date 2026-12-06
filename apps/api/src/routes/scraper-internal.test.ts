import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Schema, String as Str } from "effect"
import { ScrapeResultReportList } from "@maple/domain/http"
import { SourceId } from "@maple/primitives"
import { isValidInternalBearer } from "@maple/backend/services/auth/internal-auth"
import { toInternalScrapeTarget } from "./scraper-internal.http"

describe("internal bearer auth", () => {
	it("validates internal bearer tokens with exact match and case-insensitive scheme", () => {
		assert.isTrue(isValidInternalBearer("Bearer secret-token", "secret-token"))
		assert.isTrue(isValidInternalBearer("bearer secret-token", "secret-token"))
		assert.isTrue(isValidInternalBearer("BEARER secret-token", "secret-token"))
		assert.isFalse(isValidInternalBearer("Bearer wrong", "secret-token"))
		assert.isFalse(isValidInternalBearer("Bearer ", "secret-token"))
		assert.isFalse(isValidInternalBearer("Basic secret-token", "secret-token"))
		assert.isFalse(isValidInternalBearer(undefined, "secret-token"))
		assert.isFalse(isValidInternalBearer("Bearer secret-token", undefined))
		assert.isFalse(isValidInternalBearer("secret-token", "secret-token"))
		assert.isFalse(
			isValidInternalBearer(`Bearer ${Str.repeat("secret-token".length)("\u00e9")}`, "secret-token"),
		)
	})
})

describe("toInternalScrapeTarget", () => {
	const baseRow = {
		id: "11111111-1111-4111-8111-111111111111",
		orgId: "org_1",
		name: "Node Exporter",
		serviceName: "node",
		url: "https://node.example.com:9100/metrics",
		targetType: "prometheus",
		scrapeIntervalSeconds: 15,
		labelsJson: { env: "prod" },
		sourceId: Schema.decodeSync(SourceId)("00000000-0000-4000-8000-0000000000aa"),
	}

	const INGEST_KEY = "maple_pk_test_key"
	const NO_HEADERS: Record<string, string> = {}

	it.effect("marshals a row with parsed labels and the org's ingest key", () =>
		Effect.gen(function* () {
			const result = yield* toInternalScrapeTarget(baseRow, INGEST_KEY, NO_HEADERS)
			assert.isTrue(Option.isSome(result))
			if (Option.isNone(result)) return
			assert.strictEqual(result.value.id, baseRow.id)
			assert.strictEqual(result.value.orgId, "org_1")
			assert.strictEqual(result.value.serviceName, "node")
			assert.strictEqual(result.value.scrapeIntervalSeconds, 15)
			assert.deepStrictEqual(result.value.labels, { env: "prod" })
			assert.strictEqual(result.value.ingestKey, INGEST_KEY)
		}),
	)

	it.effect("degrades invalid labelsJson to an empty record", () =>
		Effect.gen(function* () {
			// jsonb drift: the column should hold Record<string, string>, but a row
			// written by an older deploy (or by hand) may not — the decode guard must
			// degrade it to {} instead of failing the list.
			const driftedLabels = { env: 123 }
			const result = yield* toInternalScrapeTarget(
				{ ...baseRow, labelsJson: driftedLabels },
				INGEST_KEY,
				NO_HEADERS,
			)
			assert.isTrue(Option.isSome(result))
			if (Option.isNone(result)) return
			assert.deepStrictEqual(result.value.labels, {})
		}),
	)

	it.effect("handles null labelsJson and null serviceName", () =>
		Effect.gen(function* () {
			const result = yield* toInternalScrapeTarget(
				{ ...baseRow, labelsJson: null, serviceName: null },
				INGEST_KEY,
				NO_HEADERS,
			)
			assert.isTrue(Option.isSome(result))
			if (Option.isNone(result)) return
			assert.deepStrictEqual(result.value.labels, {})
			assert.isNull(result.value.serviceName)
		}),
	)

	it.effect("drops rows that violate the schema brands instead of failing the list", () =>
		Effect.gen(function* () {
			const outOfRange = yield* toInternalScrapeTarget(
				{ ...baseRow, scrapeIntervalSeconds: 2 },
				INGEST_KEY,
				NO_HEADERS,
			)
			assert.isTrue(Option.isNone(outOfRange))
			const unknownType = yield* toInternalScrapeTarget(
				{ ...baseRow, targetType: "graphite" },
				INGEST_KEY,
				NO_HEADERS,
			)
			assert.isTrue(Option.isNone(unknownType))
		}),
	)

	it.effect("scrapes a plain target at its own url with its decrypted auth headers", () =>
		Effect.gen(function* () {
			const result = yield* toInternalScrapeTarget(baseRow, INGEST_KEY, {
				Authorization: "Bearer stored-token",
			})
			assert.isTrue(Option.isSome(result))
			if (Option.isNone(result)) return
			assert.strictEqual(result.value.targetType, "prometheus")
			assert.strictEqual(result.value.scrapeUrl, baseRow.url)
			assert.deepStrictEqual(result.value.authHeaders, { Authorization: "Bearer stored-token" })
		}),
	)

	it.effect("expands a discovered sub-target with its signed url, key, and merged labels", () =>
		Effect.gen(function* () {
			const result = yield* toInternalScrapeTarget(
				{ ...baseRow, targetType: "planetscale" },
				INGEST_KEY,
				NO_HEADERS,
				{
					url: "https://branch-1.metrics.psdb.cloud/metrics",
					signedUrl: "https://branch-1.metrics.psdb.cloud/metrics?sig=abc&exp=123",
					subTargetKey: "branch-1",
					labels: { planetscale_database_branch_id: "branch-1", env: "discovery" },
				},
			)
			assert.isTrue(Option.isSome(result))
			if (Option.isNone(result)) return
			assert.strictEqual(result.value.id, baseRow.id)
			assert.strictEqual(result.value.targetType, "planetscale")
			// Identity stays on the unsigned url; the signed form is what gets fetched.
			assert.strictEqual(result.value.url, "https://branch-1.metrics.psdb.cloud/metrics")
			assert.strictEqual(
				result.value.scrapeUrl,
				"https://branch-1.metrics.psdb.cloud/metrics?sig=abc&exp=123",
			)
			assert.deepStrictEqual(result.value.authHeaders, {})
			assert.strictEqual(result.value.subTargetKey, "branch-1")
			// The target's own labelsJson wins over discovery labels on conflicts.
			assert.deepStrictEqual(result.value.labels, {
				planetscale_database_branch_id: "branch-1",
				env: "prod",
			})
		}),
	)

	it.effect("defaults subTargetKey to null for plain targets", () =>
		Effect.gen(function* () {
			const result = yield* toInternalScrapeTarget(baseRow, INGEST_KEY, NO_HEADERS)
			assert.isTrue(Option.isSome(result))
			if (Option.isNone(result)) return
			assert.isNull(result.value.subTargetKey)
		}),
	)
})

describe("ScrapeResultReportList decoding", () => {
	const decode = Schema.decodeUnknownSync(ScrapeResultReportList)

	it("accepts legacy reports without check metadata (older scraper deploys)", () => {
		const reports = decode([
			{
				targetId: "11111111-1111-4111-8111-111111111111",
				scrapedAt: 1750000000000,
				error: "target returned HTTP 503",
			},
		])
		assert.strictEqual(reports[0]?.error, "target returned HTTP 503")
		assert.strictEqual(reports[0]?.durationMs, undefined)
	})
})
