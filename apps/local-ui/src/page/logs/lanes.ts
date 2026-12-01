import * as LogsExplorer from "@maple/views/logs/explorer"
import { type Lane, outcomeOf, slotLane } from "../../data/lanes"
import type { Model } from "./model"

const { FetchAttributeKeys, FetchFacets, FetchFirstPage, FetchNextPage, FetchPatterns, FetchVolume } =
	LogsExplorer.Commands

/** The explorer's reads this page may have in flight (see `data/lanes.ts`). */
export const lanes = ({ explorer }: Model): ReadonlyArray<Lane> => [
	...slotLane(FetchFirstPage.name, explorer.firstPage, (key) =>
		FetchFirstPage.Interrupt({ key }, outcomeOf),
	),
	...slotLane(FetchPatterns.name, explorer.patterns, (key) => FetchPatterns.Interrupt({ key }, outcomeOf)),
	...slotLane(FetchFacets.name, explorer.facets, (key) => FetchFacets.Interrupt({ key }, outcomeOf)),
	...slotLane(FetchVolume.name, explorer.volume, (key) => FetchVolume.Interrupt({ key }, outcomeOf)),
	...slotLane(FetchAttributeKeys.name, explorer.attributeKeys, (key) =>
		FetchAttributeKeys.Interrupt({ key }, outcomeOf),
	),
	...(explorer.firstPage.key === null
		? []
		: [
				nextPageLane(
					explorer.firstPage.key,
					explorer.pagination.generation,
					explorer.pagination.isFetching,
				),
			]),
]

/** The next page in flight: one per first page, retired by a reload or a new key. */
const nextPageLane = (key: string, generation: number, isInFlight: boolean): Lane => ({
	scope: FetchNextPage.name,
	key: `${key}#${generation}`,
	isInFlight,
	stop: () => FetchNextPage.Interrupt({ key, generation }, outcomeOf),
})
