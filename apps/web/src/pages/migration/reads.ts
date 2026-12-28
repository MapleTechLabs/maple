/** A list of items that is read page by page, as one. */
import type { V2MigrationItem } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { failureOf, latestValueOf } from "../../queries/result"
import type { MigrationQueries } from "./def"

export type Reads = ReadonlyArray<MigrationQueries["cannotMove"][number]>

export const itemsOf = (reads: Reads): ReadonlyArray<V2MigrationItem> =>
	Arr.flatMap(reads, (entry) => latestValueOf(entry.result)?.data ?? [])

export const readFailure = (reads: Reads): LoadFailure | null =>
	Option.getOrNull(
		Arr.findFirst(
			Arr.map(reads, (entry) => failureOf(entry.result)),
			(failure) => failure !== null,
		),
	)

export const isReading = (reads: Reads): boolean =>
	Arr.some(reads, (entry) => AsyncResult.isInitial(entry.result))

/** Where the next page starts, or null after the last one. While a page loads, where that one starts. */
export const nextCursorOf = (reads: Reads): string | null =>
	Option.getOrNull(
		Option.flatMap(
			Arr.last(Arr.filter(reads, (entry) => !AsyncResult.isInitial(entry.result))),
			(entry) => Option.fromNullishOr(latestValueOf(entry.result)?.nextCursor),
		),
	)
