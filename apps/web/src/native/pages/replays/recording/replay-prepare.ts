import { Array as Arr, Effect, Option, Order, Schema } from "effect"
import { normalizeEvents } from "./replay-events"
import { RangeMeta, rangeMetaOf, scanEvents, scanFrom } from "./replay-meta"

// A fetched range made ready for the loader: chunks parsed, the stream ordered and deduplicated,
// its markers and gaps scanned. Each chunk and each batch of the scan is its own step, followed by
// a yield: the scheduler samples the clock only every few ops, so heavy steps hand over explicitly.

/** One range's events in play order, and its meta in epoch ms (`shiftRangeMeta` moves it to the origin). */
export const PreparedRange = Schema.Struct({ events: Schema.Array(Schema.Unknown), meta: RangeMeta })
export type PreparedRange = typeof PreparedRange.Type

type Range = { readonly fromChunkSeq: number; readonly toChunkSeq: number }

/** Events the meta scan reads per step. */
const SCAN_BATCH = 2_000

/** One heavy step, then a turn for the browser. */
const step = <A>(run: () => A): Effect.Effect<A> => Effect.sync(run).pipe(Effect.tap(() => Effect.yieldNow))

/** Per-chunk parse: a malformed chunk is skipped, not fatal. */
const decodeChunk = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))

const bySeq = Order.mapInput(Order.Number, (row: { readonly chunk_seq: number }) => row.chunk_seq)

/** The range's own rows, in chunk order. */
const ownRows = <R extends { readonly chunk_seq: number }>(range: Range, rows: ReadonlyArray<R>) =>
	Arr.sort(
		Arr.filter(rows, (row) => row.chunk_seq >= range.fromChunkSeq && row.chunk_seq <= range.toChunkSeq),
		bySeq,
	)

/** Rows already parsed (fixtures and tests) made ready for the loader. */
export const prepareParsedRange = (
	range: Range,
	rows: ReadonlyArray<{ readonly chunk_seq: number; readonly events: ReadonlyArray<unknown> }>,
): Effect.Effect<PreparedRange> =>
	Effect.gen(function* () {
		const events = yield* step(() =>
			normalizeEvents(Arr.flatMap(ownRows(range, rows), (row) => row.events)),
		)
		const scanned = yield* Effect.reduce(
			Arr.chunksOf(events, SCAN_BATCH),
			() => scanFrom(0, undefined),
			(state, batch) => step(() => scanEvents(state, batch)),
		)
		return { events, meta: rangeMetaOf(range, scanned, 0) }
	})

/** The warehouse's rows (each chunk's events as JSON) made ready for the loader, a chunk per step. */
export const prepareRange = (
	range: Range,
	rows: ReadonlyArray<{ readonly chunk_seq: number; readonly events: string }>,
): Effect.Effect<PreparedRange> =>
	Effect.forEach(ownRows(range, rows), (row) =>
		step(() => ({
			chunk_seq: row.chunk_seq,
			events: Option.getOrElse(decodeChunk(row.events), (): ReadonlyArray<unknown> => []),
		})),
	).pipe(Effect.flatMap((parsed) => prepareParsedRange(range, parsed)))
