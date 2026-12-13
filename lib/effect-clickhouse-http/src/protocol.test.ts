import { imul } from "@maple/math"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Option, Schema, Stream, Array as Arr, String as Str } from "effect"
import { decodeRows } from "./protocol"
import { ClickHouseLimitError, ClickHouseProtocolError, ClickHouseServerError } from "./errors"

const encode = (s: string) => new TextEncoder().encode(s)
const info = { status: 200, queryId: "query-test", exceptionTag: "abcdefghijklmnop" }
const collect = (chunks: Uint8Array[], limits = {}) =>
	Stream.runCollect(decodeRows(Stream.fromIterable(chunks), info, limits))
const chunksAt = (bytes: Uint8Array, cut: number) => [bytes.subarray(0, cut), bytes.subarray(cut)]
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
	for (let cut = 0; cut <= wire.length; cut++) {
		it.effect(`preserves UTF-8, JSON escapes and final unterminated row at byte split ${cut}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* collect(chunksAt(wire, cut)), rows)
			}),
		)
	}
	it.effect("handles one-byte chunks and empty chunks", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(
				yield* collect(Arr.flatMap([...wire], (byte) => [new Uint8Array(), Uint8Array.of(byte)])),
				rows,
			)
		}),
	)
	it.effect("handles deterministic random fragmentation across many rows", () =>
		Effect.gen(function* () {
			const expected = Array.from({ length: 300 }, (_, n) => ({ n, s: `\n🦊${n}` }))
			const bytes = encode(
				Arr.join(
					Arr.map(expected, (r) => JSON.stringify(r)),
					"\n",
				) + "\n",
			)
			for (let seed = 1; seed <= 30; seed++) {
				let state = seed,
					position = 0
				const chunks: Uint8Array[] = []
				while (position < bytes.length) {
					state = (imul(state, 1664525) + 1013904223) >>> 0
					const size = (state % 137) + 1
					chunks.push(bytes.subarray(position, position + size))
					position += size
				}
				assert.deepStrictEqual(yield* collect(chunks), expected)
			}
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
	for (let cut = 0; cut <= lossyWire.length; cut++) {
		it.effect(`replaces invalid UTF-8 in a cell and keeps valid text at byte split ${cut}`, () =>
			Effect.gen(function* () {
				assert.deepStrictEqual(yield* collect(chunksAt(lossyWire, cut)), lossyRows)
			}),
		)
	}
	it.effect("replaces invalid UTF-8 across one-byte chunks", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(
				yield* collect(Arr.map([...lossyWire], (byte) => Uint8Array.of(byte))),
				lossyRows,
			)
		}),
	)
	it.effect("does not mistake exception-looking JSON strings for server errors", () =>
		Effect.gen(function* () {
			const rows = [{ text: frame }, { text: message }]
			assert.deepStrictEqual(
				yield* collect([
					encode(
						Arr.join(
							Arr.map(rows, (row) => JSON.stringify(row)),
							"\n",
						),
					),
				]),
				rows,
			)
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
		for (let cut = 0; cut <= bytes.length; cut++) {
			it.effect(`${name} exception survives byte split ${cut}`, () =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(collect(chunksAt(bytes, cut)))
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
		for (let cut = 0; cut <= bytes.length; cut++) {
			it.effect(`${name} exception with invalid UTF-8 survives byte split ${cut}`, () =>
				Effect.gen(function* () {
					const error = yield* Effect.flip(collect(chunksAt(bytes, cut)))
					assert.instanceOf(error, ClickHouseServerError)
					if (Schema.is(ClickHouseServerError)(error)) {
						assert.strictEqual(error.code, "6")
						assert.strictEqual(error.type, "CANNOT_PARSE_TEXT")
						assert.include(error.message, "Cannot parse string 'h��'")
					}
				}),
			)
		}
	it.effect("bounds an exception payload by raw bytes, not by its decoded size", () =>
		Effect.gen(function* () {
			const head = "Code: 6. DB::Exception: "
			const tail = " (CANNOT_PARSE_TEXT)\n"
			const fill = (size: number) =>
				concat(
					head,
					Array.from({ length: size - head.length - tail.length }, () => 0xff),
					tail,
				)
			assert.instanceOf(yield* Effect.flip(collect([fill(16 * 1024)])), ClickHouseServerError)
			assert.instanceOf(yield* Effect.flip(collect([fill(16 * 1024 + 1)])), ClickHouseProtocolError)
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
	it.effect("counts raw UTF-8 bytes, including blank lines, at exact boundaries", () =>
		Effect.gen(function* () {
			const bytes = encode('\n{"s":"🦊"}\n')
			assert.deepStrictEqual(yield* collect([bytes], { maxBytes: bytes.length }), [{ s: "🦊" }])
			const error = yield* Effect.flip(collect([bytes], { maxBytes: bytes.length - 1 }))
			assert.instanceOf(error, ClickHouseLimitError)
			if (Schema.is(ClickHouseLimitError)(error)) assert.strictEqual(error.kind, "bytes")
		}),
	)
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
	it.effect("fails before pulling the rest of a never-terminated giant row", () =>
		Effect.gen(function* () {
			let pulled = 0
			const source = Stream.fromIterable(
				Array.from({ length: 100 }, () => encode(Str.repeat(10)("x"))),
			).pipe(
				Stream.tap(() =>
					Effect.sync(() => {
						pulled++
					}),
				),
			)
			const error = yield* Effect.flip(Stream.runCollect(decodeRows(source, info, { maxBytes: 25 })))
			assert.instanceOf(error, ClickHouseLimitError)
			assert.strictEqual(pulled, 3)
		}),
	)
	it.effect("bounds individual rows across chunks and resets the count between rows", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* collect([encode("{}\n{}\n")], { maxRowBytes: 2 }), [{}, {}])
			const error = yield* Effect.flip(collect([encode('{"x"'), encode(":1}\n")], { maxRowBytes: 5 }))
			assert.instanceOf(error, ClickHouseLimitError)
			if (Schema.is(ClickHouseLimitError)(error)) assert.strictEqual(error.kind, "rowBytes")
		}),
	)
	it.effect("enforces zero and exact row counts", () =>
		Effect.gen(function* () {
			assert.deepStrictEqual(yield* collect([encode("{}\n{}\n")], { maxRows: 2 }), [{}, {}])
			assert.instanceOf(
				yield* Effect.flip(collect([encode("{}\n")], { maxRows: 0 })),
				ClickHouseLimitError,
			)
			assert.deepStrictEqual(yield* collect([], { maxRows: 0, maxBytes: 0 }), [])
		}),
	)
})

it.effect("keeps a complete framed error when the server subsequently breaks HTTP framing", () =>
	Effect.gen(function* () {
		const source = Stream.make(encode('{"ok":1}\n' + frame)).pipe(
			Stream.concat(Stream.fail("socket closed")),
		)
		const error = yield* Effect.flip(Stream.runCollect(decodeRows(source, info, {})))
		assert.instanceOf(error, ClickHouseServerError)
	}),
)
it.effect("finds the server exception following a large unfinished row", () =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(collect([encode('{"partial":"' + Str.repeat(20000)("x") + frame)]))
		assert.instanceOf(error, ClickHouseServerError)
	}),
)
it.effect("framed exceptions survive one-byte fragmentation", () =>
	Effect.gen(function* () {
		const error = yield* Effect.flip(collect(Arr.map([...encode(frame)], (byte) => Uint8Array.of(byte))))
		assert.instanceOf(error, ClickHouseServerError)
	}),
)
