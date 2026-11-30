import { Array as Arr, Effect, HashSet, Schema } from "effect"

export interface V2Page<T> {
	readonly data: ReadonlyArray<T>
	readonly has_more: boolean
	readonly next_cursor: string | null
}

export class V2PaginationCursorLoopError extends Schema.TaggedError<V2PaginationCursorLoopError>()(
	"@maple/web/services/V2PaginationCursorLoopError",
	{
		cursor: Schema.String,
		message: Schema.String,
	},
) {
	static repeated(cursor: string): V2PaginationCursorLoopError {
		return new V2PaginationCursorLoopError({
			cursor,
			message: `Pagination cursor repeated before the list completed: ${cursor}`,
		})
	}
}

/** Collect every page from a v2 list without imposing a hidden client-side cap. */
export const collectV2Pages = <T, E, R>(
	fetchPage: (cursor: string | undefined) => Effect.Effect<V2Page<T>, E, R>,
): Effect.Effect<Array<T>, E | V2PaginationCursorLoopError, R> => {
	const step = (
		cursor: string | undefined,
		seenCursors: HashSet.HashSet<string>,
		collected: Array<T>,
	): Effect.Effect<Array<T>, E | V2PaginationCursorLoopError, R> =>
		Effect.flatMap(fetchPage(cursor), (response) => {
			const data = Arr.appendAll(collected, response.data)
			const next = response.next_cursor
			if (!response.has_more || next === null) return Effect.succeed(data)
			if (HashSet.has(seenCursors, next)) return Effect.fail(V2PaginationCursorLoopError.repeated(next))
			return step(next, HashSet.add(seenCursors, next), data)
		})
	return step(undefined, HashSet.empty(), [])
}
