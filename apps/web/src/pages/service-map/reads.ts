import type { LoadFailure } from "@maple/views/data/load-failure"
import { DB_NODE_PREFIX, parseDbNodeId } from "@maple/views/service-map/graph/service-map-utils"
import type * as ServiceMap from "@maple/views/service-map/map/service-map"
import type { Stored } from "@maple/views/service-map/map/state"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../data/time-range"
import type { Wiring } from "./wiring"
import type { MapWindows } from "../../queries/service-map"
import type {
	CloudflareStatsBox,
	HyperdriveConfig,
	MapBundleBox,
	PlanetScaleDatabase,
	PlanetScaleStatsBox,
} from "./data"
import { durationSecondsOf, type MapInputs } from "./derive"

// What the page derives from its queries: the held answers, the selected database's inputs and the
// key under which the map's sources last changed.

/** The last answer a read holds: its success, or the one a failed refetch kept. */
export const heldOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): Option.Option<A> =>
	AsyncResult.isSuccess(result)
		? Option.some(result.value)
		: AsyncResult.isFailure(result)
			? Option.map(result.previousSuccess, (success) => success.value)
			: Option.none()

export const windowsOf = (result: AsyncResult.AsyncResult<MapWindows>): MapWindows | null =>
	Option.getOrNull(heldOf(result))

/** The map's reads, as the queries hold them. */
export type SourceReads = Readonly<{
	bundle: AsyncResult.AsyncResult<MapBundleBox, LoadFailure>
	cloudflare: AsyncResult.AsyncResult<CloudflareStatsBox, LoadFailure>
	planetscaleStats: AsyncResult.AsyncResult<PlanetScaleStatsBox, LoadFailure>
	planetscaleInventory: AsyncResult.AsyncResult<ReadonlyArray<PlanetScaleDatabase>, LoadFailure>
	hyperdrives: AsyncResult.AsyncResult<ReadonlyArray<HyperdriveConfig>, LoadFailure>
	stored: AsyncResult.AsyncResult<Stored>
}>

/** The reads the graph is built from, each as last answered. */
export const inputsOf = (reads: SourceReads): MapInputs => ({
	bundle: Option.getOrNull(Option.map(heldOf(reads.bundle), (box) => box.value)),
	cloudflare: Option.getOrNull(Option.map(heldOf(reads.cloudflare), (box) => box.value)),
	planetscaleStats: Option.getOrNull(Option.map(heldOf(reads.planetscaleStats), (box) => box.value)),
	planetscaleInventory: Option.getOrElse(heldOf(reads.planetscaleInventory), () => []),
	hyperdrives: Option.getOrElse(heldOf(reads.hyperdrives), () => []),
})

/** An answer the graph reads, as a query holds it. */
type SourceAnswer =
	| Wiring
	| MapBundleBox
	| CloudflareStatsBox
	| PlanetScaleStatsBox
	| ReadonlyArray<PlanetScaleDatabase>
	| ReadonlyArray<HyperdriveConfig>

const ids = new WeakMap<SourceAnswer, number>()
const counter = { next: 1 }

/** A number per answer object: a refetch's new answer gets a new one. */
const idOf = (value: SourceAnswer | null): number => {
	if (value === null) return 0
	const known = ids.get(value)
	if (known !== undefined) return known
	const id = counter.next
	counter.next = Num.increment(counter.next)
	ids.set(value, id)
	return id
}

/** Changes whenever an answer the graph reads changes, the window or the namespace pin. */
export const sourceKeyOf = (
	reads: SourceReads,
	window: TimeWindow,
	pinnedNamespace: string | null,
	wiring: Wiring | "unavailable" | null,
): string => {
	const held = <A extends SourceAnswer>(result: AsyncResult.AsyncResult<A, unknown>): A | null =>
		Option.getOrNull(heldOf(result))
	return Arr.join(
		[
			window.startTime,
			window.endTime,
			pinnedNamespace ?? "",
			wiring === "unavailable" ? wiring : String(idOf(wiring)),
			...Arr.map(
				[
					held(reads.bundle),
					held(reads.cloudflare),
					held(reads.planetscaleStats),
					held(reads.planetscaleInventory),
					held(reads.hyperdrives),
				],
				(value) => String(idOf(value)),
			),
		],
		"|",
	)
}

/** The bucket sizes the query engine's db summary query is built for (5 and 15 min, 1 h, 6 h). */
export const dbSummaryBucketSeconds = (durationSeconds: number): number =>
	durationSeconds <= Num.multiply(Num.multiply(6, 60), 60)
		? Num.multiply(5, 60)
		: durationSeconds <= Num.multiply(Num.multiply(24, 60), 60)
			? Num.multiply(15, 60)
			: durationSeconds <= Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60)
				? Num.multiply(60, 60)
				: Num.multiply(Num.multiply(6, 60), 60)

/** The selected database node, with its PlanetScale overlay when the inventory matched it. */
export const selectedDatabase = (map: Option.Option<ServiceMap.Model>) =>
	Option.flatMap(map, (current) =>
		Option.map(
			Option.filter(current.selectedId, (id) => Str.startsWith(DB_NODE_PREFIX)(id)),
			(id) => ({
				id,
				...parseDbNodeId(id),
				planetscale: Option.getOrUndefined(
					Arr.findFirst(current.source.rawNodes, (node) => node.id === id),
				)?.data.planetscale,
			}),
		),
	)

export const dbSummaryInput = (
	database: Readonly<{ dbSystem: string; dbNamespace: string }>,
	window: TimeWindow,
	deploymentEnv: string | undefined,
) => ({
	dbSystem: database.dbSystem,
	dbNamespace: database.dbNamespace,
	startTime: window.startTime,
	endTime: window.endTime,
	deploymentEnv,
	bucketSeconds: dbSummaryBucketSeconds(durationSecondsOf(window)),
	topN: 8,
})
