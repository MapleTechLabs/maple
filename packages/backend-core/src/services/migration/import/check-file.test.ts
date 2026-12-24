import { gzipSync } from "node:zlib"
import { assert, describe, it } from "@effect/vitest"
import type { MigrationFileSignal } from "@maple/domain/migration/model"
import { MIGRATION_FILE_LIMITS } from "@maple/domain/migration/spec"
import { Array as Arr, Effect, Number as Num, Record as Rec, Schema, String as Str } from "effect"
import { checkMigrationFile } from "./check-file"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const toJson = (value: unknown) => encodeJson(value)
const gzipText = (text: string) => new Uint8Array(gzipSync(text))
const gzipRecords = (records: ReadonlyArray<unknown>) => gzipText(Arr.join(Arr.map(records, toJson), "\n"))

const DAY = "2026-12-01"
const check = (compressed: Uint8Array, signal: MigrationFileSignal = "logs") =>
	checkMigrationFile(compressed, { signal, day: DAY })
const errorsOf = (records: ReadonlyArray<unknown>, signal: MigrationFileSignal = "logs") =>
	Effect.map(check(gzipRecords(records), signal), (result) => result.errors)

const log = { type: "log", time: "2026-12-01T10:00:00.5Z", service: "api", body: "hello" }
const span = {
	type: "span",
	trace_id: "0123456789abcdef0123456789abcdef",
	span_id: "0123456789abcdef",
	name: "GET /",
	service: "api",
	time: "2026-12-01T10:00:00Z",
	duration_ms: 12.5,
}

describe("checkMigrationFile", () => {
	it.effect("counts the records and the uncompressed size", () =>
		Effect.gen(function* () {
			const text = `${toJson(log)}\n\n${toJson({ ...log, service: "web" })}\r\n${toJson(log)}`
			const result = yield* check(gzipText(text))
			assert.deepStrictEqual(result, {
				records: 3,
				bytes: text.length,
				errorCount: 0,
				errors: [],
			})
		}),
	)

	it.effect("takes a full record of every signal", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* errorsOf([span], "traces"), [])
			assert.deepStrictEqual(
				yield* errorsOf(
					[
						{
							type: "metric",
							time: log.time,
							service: "api",
							name: "m",
							kind: "counter",
							value: 1,
						},
						{
							type: "metric",
							time: log.time,
							service: "api",
							name: "m",
							kind: "gauge",
							value: -1,
						},
					],
					"metrics",
				),
				[],
			)
			assert.deepStrictEqual(
				yield* errorsOf(
					[
						{ type: "event", time: log.time, name: "signup" },
						{ type: "event", time: log.time, name: "$pageview", url: "https://a.test/" },
					],
					"events",
				),
				[],
			)
			// An issue's file is dated by its upload, so its own times are free.
			assert.deepStrictEqual(
				yield* errorsOf(
					[
						{
							type: "issue",
							source_id: "1",
							title: "Boom",
							service: "api",
							status: "open",
							first_seen: "2025-01-01T00:00:00Z",
							last_seen: "2026-01-01T00:00:00Z",
							count: 3,
							exception: { type: "Error" },
						},
					],
					"issues",
				),
				[],
			)
		}),
	)

	it.effect("names the line, the field and what is wrong", () =>
		Effect.gen(function* () {
			const { body: _body, ...withoutBody } = log
			const text = Arr.join(
				[
					toJson(log),
					"{not json",
					"[1]",
					toJson(withoutBody),
					toJson({ ...log, level: "info" }),
					toJson({ ...log, severity: "loud" }),
					toJson({ ...log, time: "yesterday" }),
					toJson({ ...log, time: "2026-12-01T25:00:00Z" }),
					toJson({ ...log, attributes: { nested: { a: 1 } } }),
					toJson({ ...log, trace_id: "ABC" }),
				],
				"\n",
			)
			const result = yield* check(gzipText(text))
			assert.deepStrictEqual(result.errors, [
				{ line: 2, field: null, problem: "Not valid JSON." },
				{ line: 3, field: null, problem: "Not a log record: a line holds one JSON object." },
				{ line: 4, field: "body", problem: "Missing." },
				{
					line: 5,
					field: "level",
					problem: "Not a field of a log record. Put it in `attributes`, or leave it out.",
				},
				{
					line: 6,
					field: "severity",
					problem: 'Expected "trace" | "debug" | "info" | "warn" | "error" | "fatal".',
				},
				{
					line: 7,
					field: "time",
					problem: "Expected an ISO 8601 time with a time zone, like 2026-12-22T14:03:07.123Z.",
				},
				{ line: 8, field: "time", problem: "Expected a time that exists." },
				{
					line: 9,
					field: "attributes.nested",
					problem: "Expected string | number | boolean | array.",
				},
				{ line: 10, field: "trace_id", problem: "Expected 32 lowercase hex characters." },
			])
			assert.strictEqual(result.errorCount, 9)
			assert.strictEqual(result.records, 10)
		}),
	)

	it.effect("takes only times of the day, in UTC", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(
				yield* errorsOf([
					{ ...log, time: "2026-12-01T00:00:00Z" },
					{ ...log, time: "2026-12-02T00:30:00+01:00" },
					{ ...log, time: "2026-12-01T00:30:00+01:00" },
					{ ...log, time: "2026-12-02T00:00:00Z" },
				]),
				[
					{ line: 3, field: "time", problem: "Not within 2026-12-01 UTC." },
					{ line: 4, field: "time", problem: "Not within 2026-12-01 UTC." },
				],
			)
		}),
	)

	it.effect("refuses a page view without a URL and a negative counter", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(
				yield* errorsOf([{ type: "event", time: log.time, name: "$pageview" }], "events"),
				[{ line: 1, field: "url", problem: "Missing. A page view needs the page's URL." }],
			)
			const [error] = yield* errorsOf(
				[{ type: "metric", time: log.time, service: "api", name: "m", kind: "counter", value: -1 }],
				"metrics",
			)
			assert.strictEqual(error?.field, "value")
		}),
	)

	it.effect("takes names that are no service of the migration", () =>
		Effect.gen(function* () {
			const result = yield* check(gzipRecords([log, { ...log, service: "old-api" }]))
			assert.deepInclude(result, { records: 2, errorCount: 0 })
		}),
	)

	it.effect("shows the first 20 errors and counts all", () =>
		Effect.gen(function* () {
			const result = yield* check(gzipRecords(Arr.makeBy(50, () => ({ ...log, body: 1 }))))
			assert.strictEqual(result.errors.length, 20)
			assert.strictEqual(result.errorCount, 50)
		}),
	)

	it.effect("stops reading after 200 wrong lines", () =>
		Effect.gen(function* () {
			const wrong = { ...log, body: 1, severity: "loud" }
			const result = yield* check(gzipRecords(Arr.makeBy(5000, () => wrong)))
			assert.deepInclude(result, { errorCount: 200, records: 200 })
			assert.strictEqual(result.errors.length, 20)
		}),
	)

	it.effect("refuses a record with more than 1,000 keys, nested ones included", () =>
		Effect.gen(function* () {
			const attributes = (count: number) =>
				Rec.fromEntries(Arr.makeBy(count, (index) => [`k${index}`, index] as const))
			// Five keys of the record itself.
			const errors = yield* errorsOf([
				{ ...log, attributes: attributes(995) },
				{ ...log, attributes: attributes(996) },
			])
			assert.deepStrictEqual(errors, [
				{ line: 2, field: null, problem: "More than 1000 keys. Keep the ones somebody looks for." },
			])
		}),
	)

	it.effect("refuses a file without records", () =>
		Effect.gen(function* () {
			const result = yield* check(gzipText("\n \n"))
			assert.strictEqual(result.errorCount, 1)
			assert.include(result.errors[0]?.problem, "parts: 0")
		}),
	)

	it.effect("refuses a line over the limit without keeping it", () =>
		Effect.gen(function* () {
			const long = toJson({ ...log, body: Str.repeat(MIGRATION_FILE_LIMITS.lineBytes)("x") })
			const result = yield* check(gzipText(`${long}\n${toJson(log)}`))
			assert.deepStrictEqual(result.errors, [
				{ line: 1, field: null, problem: "Longer than 1 MiB, or not UTF-8." },
			])
			assert.strictEqual(result.records, 2)
		}),
	)

	it.effect("refuses text that is not UTF-8", () =>
		Effect.gen(function* () {
			const result = yield* check(new Uint8Array(gzipSync(Uint8Array.from([0x22, 0xff, 0x22]))))
			assert.strictEqual(result.errors[0]?.line, 1)
		}),
	)

	const messageOf = (compressed: Uint8Array) =>
		Effect.map(Effect.flip(check(compressed)), (error) => error.message)

	it.effect("fails on a body that is not a whole gzip file", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* messageOf(new Uint8Array(0)), "The body is empty.")
			assert.include(yield* messageOf(new TextEncoder().encode(toJson(log))), "not gzip")
			const whole = gzipRecords(Arr.makeBy(500, (index) => ({ ...log, body: `${index}` })))
			assert.include(yield* messageOf(whole.subarray(0, 200)), "incomplete or damaged")
			const damaged = whole.slice()
			damaged.fill(0, 100, 200)
			assert.include(yield* messageOf(damaged), "incomplete or damaged")
		}),
	)

	it.effect("stops a gzip bomb at the size limit", () =>
		Effect.gen(function* () {
			const size = Num.sum(MIGRATION_FILE_LIMITS.decompressedBytes, 1)
			const bomb = new Uint8Array(gzipSync(new Uint8Array(size).fill(0x20)))
			assert.isBelow(bomb.byteLength, 100_000)
			assert.strictEqual(
				yield* messageOf(bomb),
				"The file is larger than 64 MiB uncompressed. Split the day into more parts.",
			)
		}),
	)

	it.effect("stops at the record limit", () =>
		Effect.gen(function* () {
			const lines = Str.repeat(Num.increment(MIGRATION_FILE_LIMITS.records))(`${toJson(log)}\n`)
			assert.include(yield* messageOf(gzipText(lines)), "more than 50000 records")
		}),
	)
})
