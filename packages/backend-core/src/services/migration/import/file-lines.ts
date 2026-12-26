// Reads a migration file line by line without ever holding the whole of it: a full file is 64 MiB
// of text, and a Worker has 128 MiB for everything.

import { MigrationInvalidError } from "@maple/domain/migration/model"
import { MIGRATION_FILE_LIMITS } from "@maple/domain/migration/spec"
import { Array as Arr, Effect, Number as Num, Option, Result, Stream, String as Str } from "effect"

export interface MigrationFileLine {
	/** Counted from 1, blank lines included. */
	readonly line: number
	/** Null when the line is longer than allowed or not UTF-8. */
	readonly text: string | null
}

export interface MigrationFileChunk {
	readonly lines: ReadonlyArray<MigrationFileLine>
	/** Uncompressed size read so far. */
	readonly bytes: number
}

const NEWLINE = 10
const mebibytes = (bytes: number) => `${Num.divideUnsafe(bytes, 1_048_576)} MiB`

const unreadable = (message: string) => new MigrationInvalidError({ message })
const NOT_GZIP = "The body is not gzip. Send gzipped JSON lines."
const CORRUPT = "The gzip data is incomplete or damaged. Send the file again."

const isGzip = (bytes: Uint8Array) => bytes[0] === 0x1f && bytes[1] === 0x8b

/** Cuts chunks of bytes into lines. A line longer than the limit is counted and dropped as it passes. */
const makeLineSplitter = () => {
	const decoder = new TextDecoder("utf-8", { fatal: true })
	const decode = (bytes: Uint8Array) =>
		Option.getOrNull(
			Result.getSuccess(
				Result.try({ try: () => decoder.decode(bytes), catch: () => "not UTF-8" as const }),
			),
		)
	let line = 0
	let started: Array<Uint8Array> = []
	let startedBytes = 0

	const finish = (rest: Uint8Array): MigrationFileLine => {
		line = Num.increment(line)
		const size = Num.sum(startedBytes, rest.byteLength)
		const pieces = started
		started = []
		startedBytes = 0
		if (size > MIGRATION_FILE_LIMITS.lineBytes) return { line, text: null }
		if (pieces.length === 0) return { line, text: decode(rest) }
		const whole = new Uint8Array(size)
		let offset = 0
		Arr.forEach([...pieces, rest], (piece) => {
			whole.set(piece, offset)
			offset = Num.sum(offset, piece.byteLength)
		})
		return { line, text: decode(whole) }
	}

	return {
		push: (chunk: Uint8Array): ReadonlyArray<MigrationFileLine> => {
			const lines: Array<MigrationFileLine> = []
			let from = 0
			let at = chunk.indexOf(NEWLINE)
			while (at !== -1) {
				lines.push(finish(chunk.subarray(from, at)))
				from = Num.increment(at)
				at = chunk.indexOf(NEWLINE, from)
			}
			const rest = chunk.subarray(from)
			startedBytes = Num.sum(startedBytes, rest.byteLength)
			// Copied: the piece outlives the chunk. Past the limit only its size still matters.
			if (rest.byteLength > 0 && startedBytes <= MIGRATION_FILE_LIMITS.lineBytes) {
				started.push(rest.slice())
			}
			return lines
		},
		/** The last line when the file does not end with a newline. */
		end: (): ReadonlyArray<MigrationFileLine> => (startedBytes > 0 ? [finish(new Uint8Array(0))] : []),
	}
}

const isRecord = (line: MigrationFileLine) => line.text === null || Str.trim(line.text) !== ""

/**
 * The file's records as they are decompressed, a few at a time. Fails as soon as the file is not
 * readable or passes a limit, whatever the compressed size promised.
 */
export const migrationFileLines = (
	compressed: Uint8Array,
): Stream.Stream<MigrationFileChunk, MigrationInvalidError> =>
	Stream.suspend(() => {
		if (compressed.byteLength === 0) return Stream.fail(unreadable("The body is empty."))
		if (!isGzip(compressed)) return Stream.fail(unreadable(NOT_GZIP))
		const splitter = makeLineSplitter()
		let bytes = 0
		let records = 0
		const checked = (lines: ReadonlyArray<MigrationFileLine>) => {
			const kept = Arr.filter(lines, isRecord)
			records = Num.sum(records, kept.length)
			return records > MIGRATION_FILE_LIMITS.records
				? Effect.fail(
						unreadable(
							`The file holds more than ${MIGRATION_FILE_LIMITS.records} records. Split the day into more parts.`,
						),
					)
				: Effect.succeed({ lines: kept, bytes })
		}
		return Stream.fromReadableStream<Uint8Array, MigrationInvalidError>({
			evaluate: () =>
				new Blob([compressed as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip")),
			onError: () => unreadable(CORRUPT),
		}).pipe(
			Stream.mapEffect((chunk) => {
				bytes = Num.sum(bytes, chunk.byteLength)
				return bytes > MIGRATION_FILE_LIMITS.decompressedBytes
					? Effect.fail(
							unreadable(
								`The file is larger than ${mebibytes(MIGRATION_FILE_LIMITS.decompressedBytes)} uncompressed. Split the day into more parts.`,
							),
						)
					: checked(splitter.push(chunk))
			}),
			Stream.concat(Stream.fromEffect(Effect.suspend(() => checked(splitter.end())))),
		)
	})
