import { Number as Num, Array as Arr, Effect, Option, Result, Schema, Stream, String as Str } from "effect"
import { ClickHouseLimitError, ClickHouseProtocolError, ClickHouseServerError, serverError } from "./errors"

export interface Limits {
	/** Total decompressed response bytes, including whitespace and exception frames. */
	readonly maxBytes?: number
	readonly maxRows?: number
	/** Maximum bytes in an individual unfinished row. Default: 16 MiB. */
	readonly maxRowBytes?: number
}
export interface ResponseInfo {
	readonly status: number
	readonly queryId: string
	readonly exceptionTag?: string
}
export type ProtocolFailure = ClickHouseLimitError | ClickHouseProtocolError | ClickHouseServerError
const ERROR_BYTES = Num.multiply(16, 1024)
// One char per byte, so offsets and lengths in the string are raw byte counts.
const toByteString = (bytes: Uint8Array): string => String.fromCharCode(...bytes)
const fromByteString = (text: string): Uint8Array =>
	Uint8Array.from(text, (char) => Option.getOrElse(Str.charCodeAt(char, 0), () => 0))
const isRow = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)
const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))

export interface DecodeStats {
	bytes: number
}

/** Synchronous framing state with typed Result failures; the stream lifts them into Effect. */
class Decoder {
	private buffer: Uint8Array = new Uint8Array(0)
	private length = 0
	private bytes = 0
	private rows = 0
	/** Unparsed lines as a byte string (see `toByteString`), bounded by `ERROR_BYTES`. */
	private invalid = ""
	private invalidBytes = 0
	// Lenient: a cell holding raw bytes (a cut character, an aggregate state)
	// decodes to U+FFFD instead of failing the whole response.
	private readonly utf8 = new TextDecoder("utf-8", { ignoreBOM: true })
	constructor(
		private readonly info: ResponseInfo,
		private readonly limits: Limits,
		private readonly stats?: DecodeStats,
	) {}

	private protocol(message: string): Result.Result<never, ClickHouseProtocolError> {
		return Result.fail(
			new ClickHouseProtocolError({
				...this.info,
				message: `Failed to parse ClickHouse response: ${message}`,
			}),
		)
	}
	private limit(
		kind: "bytes" | "rows" | "rowBytes",
		limit: number,
	): Result.Result<never, ClickHouseLimitError> {
		return Result.fail(
			new ClickHouseLimitError({
				...this.info,
				kind,
				limit,
				message: `ClickHouse response exceeded ${kind} limit (${limit})`,
			}),
		)
	}
	private append(bytes: Uint8Array): Result.Result<void, ProtocolFailure> {
		const max =
			this.invalidBytes > 0
				? ERROR_BYTES
				: (this.limits.maxRowBytes ?? Num.multiply(Num.multiply(16, 1024), 1024))
		if (Num.sum(this.length, bytes.length) > max) {
			if (this.invalidBytes > 0) return this.protocol("exception payload exceeds 16 KiB")
			return this.limit("rowBytes", max)
		}
		if (Num.sum(this.length, bytes.length) > this.buffer.length) {
			const capacity = Num.ReducerMin.combine(
				max,
				Num.ReducerMax.combineAll([
					Num.sum(this.length, bytes.length),
					Num.multiply(this.buffer.length, 2),
					1024,
				]),
			)
			const next = new Uint8Array(capacity)
			next.set(this.buffer.subarray(0, this.length))
			this.buffer = next
		}
		this.buffer.set(bytes, this.length)
		this.length = Num.sum(this.length, bytes.length)
		return Result.succeed(undefined)
	}
	/** The buffered line, valid until the next `append`. Rows are decoded whole, never per chunk. */
	private takeLine(): Uint8Array {
		const bytes = this.buffer.subarray(0, this.length)
		this.length = 0
		return bytes
	}
	private line(
		bytes: Uint8Array,
		out: Record<string, unknown>[],
		ended = true,
	): Result.Result<void, ProtocolFailure> {
		if (this.invalidBytes > 0) {
			return this.addInvalid(bytes, ended)
		}
		const text = this.utf8.decode(bytes)
		if (Str.trim(text) === "") return Result.succeed(undefined)
		// BOUNDARY: untrusted wire data, validated as an object row below.
		const parsed = decodeJson(text)
		if (Result.isFailure(parsed)) {
			return this.addInvalid(bytes, ended)
		}
		const value = parsed.success
		if (!isRow(value)) return this.protocol("expected a JSON object row")
		this.rows = Num.increment(this.rows)
		if (this.limits.maxRows !== undefined && this.rows > this.limits.maxRows)
			return this.limit("rows", this.limits.maxRows)
		out.push(value)
		return Result.succeed(undefined)
	}
	private addInvalid(bytes: Uint8Array, ended: boolean): Result.Result<void, ClickHouseProtocolError> {
		const size = Num.sum(bytes.length, ended ? 1 : 0)
		if (this.invalidBytes === 0 && size > ERROR_BYTES) {
			// Discard a large incomplete JSON row, but still allow a following
			// bounded exception frame to identify the actual server failure.
			this.invalidBytes = 1
			return Result.succeed(undefined)
		}
		this.invalidBytes = Num.sum(this.invalidBytes, size)
		if (this.invalidBytes > ERROR_BYTES)
			return this.protocol("malformed row or exception payload exceeds 16 KiB")
		this.invalid = `${this.invalid}${toByteString(bytes)}${ended ? "\n" : ""}`
		return Result.succeed(undefined)
	}
	push(chunk: Uint8Array): Result.Result<Record<string, unknown>[], ProtocolFailure> {
		this.bytes = Num.sum(this.bytes, chunk.length)
		if (this.stats !== undefined) this.stats.bytes = this.bytes
		if (this.limits.maxBytes !== undefined && this.bytes > this.limits.maxBytes) {
			return this.limit("bytes", this.limits.maxBytes)
		}
		const out: Record<string, unknown>[] = []
		let start = 0
		for (;;) {
			const nl = chunk.indexOf(10, start)
			if (nl === -1) break
			if (this.length === 0) {
				const max =
					this.invalidBytes > 0
						? ERROR_BYTES
						: (this.limits.maxRowBytes ?? Num.multiply(Num.multiply(16, 1024), 1024))
				if (Num.subtract(nl, start) > max) {
					if (this.invalidBytes > 0) return this.protocol("exception payload exceeds 16 KiB")
					return this.limit("rowBytes", max)
				}
				const lineResult = this.line(chunk.subarray(start, nl), out)
				if (Result.isFailure(lineResult)) return Result.fail(lineResult.failure)
			} else {
				const appended = this.append(chunk.subarray(start, nl))
				if (Result.isFailure(appended)) return Result.fail(appended.failure)
				const lineResult = this.line(this.takeLine(), out)
				if (Result.isFailure(lineResult)) return Result.fail(lineResult.failure)
			}
			start = Num.increment(nl)
		}
		if (start < chunk.length) {
			const appended = this.append(chunk.subarray(start))
			if (Result.isFailure(appended)) return Result.fail(appended.failure)
		}
		// ClickHouse may close chunked HTTP without a terminal HTTP chunk after
		// writing an exception. Recognize a complete exception before awaiting EOF,
		// otherwise the ensuing transport failure would hide the server error.
		if (this.invalidBytes > 0) {
			if (
				Str.endsWith("\r\n__exception__\r\n")(this.invalid) &&
				Option.exists(
					Option.all([
						Str.indexOf("__exception__\r\n")(this.invalid),
						Str.lastIndexOf("__exception__\r\n")(this.invalid),
					]),
					([first, last]) => first !== last,
				)
			) {
				return this.finish()
			}
			if (
				!Str.includes("__exception__")(this.invalid) &&
				/\b(?:Code|Error):\s*\d+[^\n]*Exception:[\s\S]*\([A-Z][A-Z0-9_]{2,}\)[^\n]*\n$/.test(
					this.invalid,
				)
			) {
				return this.finish()
			}
		}
		return Result.succeed(out)
	}
	finish(): Result.Result<Record<string, unknown>[], ProtocolFailure> {
		const out: Record<string, unknown>[] = []
		if (this.length > 0) {
			const lineResult = this.line(this.takeLine(), out, false)
			if (Result.isFailure(lineResult)) return Result.fail(lineResult.failure)
		}
		if (this.invalidBytes === 0) return Result.succeed(out)
		const text = this.invalid
		const readable = (part: string) => this.utf8.decode(fromByteString(part))
		const marker = Str.indexOf("__exception__\r\n")(text)
		if (Option.isSome(marker)) {
			// A server exception may follow an unfinished JSON row. Validate the frame,
			// its echoed header tag, and its raw byte length before extracting it.
			const frame = Str.slice(marker.value)(text)
			const lines = Str.split("\r\n")(frame)
			const tag = lines[1]
			if (!tag || !/^[A-Za-z0-9_-]{1,128}$/.test(tag) || tag !== this.info.exceptionTag)
				return this.protocol("invalid exception tag")
			if (!Str.endsWith("\r\n__exception__\r\n")(frame))
				return this.protocol("truncated exception frame")
			const footerEnd = Num.subtract(frame.length, "\r\n__exception__\r\n".length)
			const footerStart = Option.match(Str.lastIndexOf("\n")(Str.slice(0, footerEnd)(frame)), {
				onNone: () => 0,
				onSome: (newline) => Num.increment(newline),
			})
			const footer = Str.slice(footerStart, footerEnd)(frame)
			const match = /^(\d+) ([A-Za-z0-9_-]+)$/.exec(footer)
			if (!match || match[2] !== tag) return this.protocol("invalid exception footer")
			const message = Str.slice(
				Num.sum(Num.sum("__exception__\r\n".length, tag.length), 2),
				footerStart,
			)(frame)
			if (message.length !== Number(match[1])) return this.protocol("invalid exception byte length")
			return Result.fail(serverError(readable(message), this.info.status, this.info.queryId))
		}
		if (/\b(?:Code|Error):\s*\d+[^\n]*Exception:/.test(text))
			return Result.fail(serverError(readable(text), this.info.status, this.info.queryId))
		return this.protocol("malformed or truncated JSONEachRow")
	}
}

export const decodeRows = <E, R>(
	source: Stream.Stream<Uint8Array, E, R>,
	info: ResponseInfo,
	limits: Limits,
	stats?: DecodeStats,
) =>
	Stream.unwrap(
		Effect.sync(() => {
			const decoder = new Decoder(info, limits, stats)
			return source.pipe(
				Stream.mapEffect((chunk) => Effect.suspend(() => Effect.fromResult(decoder.push(chunk)))),
				Stream.concat(Stream.fromEffect(Effect.suspend(() => Effect.fromResult(decoder.finish())))),
				Stream.flattenIterable,
			)
		}),
	)
