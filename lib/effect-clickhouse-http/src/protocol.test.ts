import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Schema, Stream, Array as Arr, String as Str } from "effect"
import { decodeRows } from "./protocol"
import { ClickHouseLimitError, ClickHouseProtocolError, ClickHouseServerError } from "./errors"

const encode = (s: string) => new TextEncoder().encode(s)
const info = { status: 200, queryId: "query-test", exceptionTag: "abcdefghijklmnop" }
const collect = (chunks: Uint8Array[], limits = {}) =>
	Stream.runCollect(decodeRows(Stream.fromIterable(chunks), info, limits))
const oneByteChunks = (bytes: Uint8Array) => Arr.map([...bytes], (byte) => Uint8Array.of(byte))
/** Wire bytes from text parts and raw byte parts, for sequences a string cannot hold. */
const concat = (...parts: ReadonlyArray<string | ReadonlyArray<number>>) =>
	Uint8Array.from(Arr.flatMap(parts, (part) => (typeof part === "string" ? [...encode(part)] : part)))
const message = "Code: 395. DB::Exception: oh no 🦊. (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)\n"
const frame = `\r\n__exception__\r\n${info.exceptionTag}\r\n${message}${encode(message).length} ${info.exceptionTag}\r\n__exception__\r\n`

describe("JSONEachRow framing", () => {
	const rows = [
		{ text: "héllo 🦊 東京", quote: '\\"\n\r', n: "18446744073709551615", nested: { a: [1, null] } },
		{ ok: true },
	]
	const wire = encode(`\r\n${JSON.stringify(rows[0])}\r\n\n${JSON.stringify(rows[1])}`)
	it.effect("preserves UTF-8, JSON escapes and a final unterminated row", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* collect([wire]), rows)
		}),
	)

	for (const wire of ["", "\n\r\n \n"])
		it.effect(`accepts empty results ${JSON.stringify(wire)}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* collect([encode(wire)]), [])
			}),
		)
	for (const wire of [
		'{"x":',
		'{"x":1}\n{"x":',
		"null\n",
		"[]\n",
		"42\n",
		"true\n",
		'"text"\n',
		'{"x":1} garbage\n',
		'\ufeff{"x":1}\n',
	]) {
		it.effect(`rejects malformed row ${JSON.stringify(wire)}`, () =>
			Effect.gen(function* () {
				assert.instanceOf(yield* Effect.flip(collect([encode(wire)])), ClickHouseProtocolError)
			}),
		)
	}
	// Invalid bytes outside a JSON string leave no row to recover.
	for (const bytes of [Uint8Array.of(0xff, 10), Uint8Array.of(0xc3), concat('{"x":1}', [0xff], "\n")]) {
		it.effect(`rejects invalid UTF-8 outside a string ${bytes}`, () =>
			Effect.gen(function* () {
				assert.instanceOf(yield* Effect.flip(collect([bytes])), ClickHouseProtocolError)
			}),
		)
	}
	// "h" plus the first byte of "é" (a cut character), a lone 0xff and an overlong "/".
	const lossyWire = concat(
		'{"before":"東京"}\n{"cut":"h',
		[0xc3],
		'","raw":"a',
		[0xff],
		'b","overlong":"',
		[0xc0, 0xaf],
		'","ok":"é🦊"}\n{"after":"🦊"}\n',
	)
	const lossyRows = [
		{ before: "東京" },
		{ cut: "h�", raw: "a�b", overlong: "��", ok: "é🦊" },
		{ after: "🦊" },
	]
	it.effect("replaces invalid UTF-8 across one-byte chunks", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* collect(oneByteChunks(lossyWire)), lossyRows)
		}),
	)
})

describe("errors after HTTP 200", () => {
	for (const [name, wire] of [
		["legacy", `{"ok":1}\n${message}`],
		["framed", `{"ok":1}\n${frame}`],
		["partial-row-framed", `{"partial":${frame}`],
	] as const) {
		const bytes = encode(wire)
		it.effect(`${name} exception survives one-byte chunks`, () =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(collect(oneByteChunks(bytes)))
				assert.instanceOf(error, ClickHouseServerError)
				if (Schema.is(ClickHouseServerError)(error)) {
					assert.strictEqual(error.code, "395")
					assert.strictEqual(error.type, "FUNCTION_THROW_IF_VALUE_IS_NON_ZERO")
					assert.strictEqual(error.queryId, info.queryId)
					assert.include(error.message, "🦊")
				}
			}),
		)
	}
	// The server counts the message in raw bytes, so 0xff is one byte, not a 3-byte U+FFFD.
	const rawMessage = concat(
		"Code: 6. DB::Exception: Cannot parse string 'h",
		[0xc3, 0xff],
		"'. (CANNOT_PARSE_TEXT)\n",
	)
	const rawFrame = concat(
		'{"partial":"h',
		[0xc3],
		`\r\n__exception__\r\n${info.exceptionTag}\r\n`,
		[...rawMessage],
		`${rawMessage.length} ${info.exceptionTag}\r\n__exception__\r\n`,
	)
	for (const [name, bytes] of [
		["framed", rawFrame],
		["legacy", concat('{"ok":1}\n', [...rawMessage])],
	] as const)
		it.effect(`${name} exception with invalid UTF-8 survives one-byte chunks`, () =>
			Effect.gen(function* () {
				const error = yield* Effect.flip(collect(oneByteChunks(bytes)))
				assert.instanceOf(error, ClickHouseServerError)
				if (Schema.is(ClickHouseServerError)(error)) {
					assert.strictEqual(error.code, "6")
					assert.strictEqual(error.type, "CANNOT_PARSE_TEXT")
					assert.include(error.message, "Cannot parse string 'h��'")
				}
			}),
		)

	for (const [name, bad] of [
		["wrong tag", Str.replaceAll(info.exceptionTag, "wrong")(frame)],
		["wrong length", Str.replace(`${encode(message).length} `, "1 ")(frame)],
		["truncated footer", Str.slice(0, -1)(frame)],
		["missing footer", Str.slice(0, Option.getOrThrow(Str.lastIndexOf("__exception__")(frame)))(frame)],
		["trailing data", frame + '{"ok":1}\n'],
		["oversized exception", "__exception__\r\n" + Str.repeat(17000)("x") + "\n"],
	] as const)
		it.effect(`rejects ${name}`, () =>
			Effect.gen(function* () {
				assert.instanceOf(yield* Effect.flip(collect([encode(bad)])), ClickHouseProtocolError)
			}),
		)
})

describe("bounds before row assembly", () => {
	it.effect("counts an invalid byte once against the byte and row limits", () =>
		Effect.gen(function* () {
			const bytes = concat('{"s":"', [0xff], '"}\n')
			const row = [{ s: "�" }]
			assert.deepStrictEqual(yield* collect([bytes], { maxBytes: bytes.length }), row)
			assert.deepStrictEqual(yield* collect([bytes], { maxRowBytes: bytes.length - 1 }), row)
			assert.instanceOf(
				yield* Effect.flip(collect([bytes], { maxRowBytes: bytes.length - 2 })),
				ClickHouseLimitError,
			)
		}),
	)
})
