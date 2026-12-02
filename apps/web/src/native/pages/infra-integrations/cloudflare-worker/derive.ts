/** The Worker page's derived data (as the Foldkit `cloudflare/worker/derive`): its row, account, traces, deploys. */
import {
	mergeWorkerRows,
	type WorkerListRow,
} from "../../../../page/infra-integrations/cloudflare/list-model"
import { deployMarkers } from "../../../../page/infra-integrations/cloudflare/worker-signals"
import { toIsoBucket } from "@maple/web-data/warehouse/timeseries-utils"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import type { ChartEventMarker } from "@maple/views/charts/event-marker-spec"
import type {
	PlatformResources,
	Release,
	Status,
	WorkerRow,
} from "../../../../page/infra-integrations/cloudflare/data"
import { Array as Arr, String as Str, Option } from "effect"

export type Traced = Readonly<{ service: string; spans: number; errors: number }>

export type PageData = Readonly<{
	row: WorkerListRow | null
	accountName: string | null
	traced: Traced | null
	markers: ReadonlyArray<ChartEventMarker>
	currentVersion: string | null
}>

export type PageReads = Readonly<{
	scriptName: string
	search: Readonly<{ account?: string | undefined }>
	window: Readonly<{ startTime: string; endTime: string }> | null
	status: Status | null
	workers: ReadonlyArray<WorkerRow> | null
	platform: PlatformResources | null
	releases: ReadonlyArray<Release> | null
}>

export const pageOf = (model: PageReads): PageData => {
	const workers = model.workers
	const durableObjects = model.platform?.durableObjects ?? []
	const row =
		workers === null
			? null
			: Option.getOrNull(
					Arr.findFirst(
						mergeWorkerRows(workers, durableObjects),
						(worker) =>
							worker.scriptName === model.scriptName &&
							(model.search.account === undefined || worker.accountId === model.search.account),
					),
				)
	// Releases carry no account, so for a name shared across accounts they would mix both Workers.
	const loaded = model.releases
	const releases: ReadonlyArray<Release> | null =
		loaded === null || row?.nameInOtherAccounts === true
			? null
			: Arr.filter(loaded, (release) => release.serviceName === model.scriptName)
	const status = model.status
	const accounts = status?.accounts ?? []
	const accountId = row?.accountId ?? model.search.account
	const accountName =
		status === null
			? null
			: accounts.length > 1
				? Arr.findFirst(accounts, (account) => account.accountId === accountId).pipe(
						Option.flatMapNullishOr((found) => found.accountName),
						Option.getOrNull,
					)
				: (status.accountName ?? null)
	const traced =
		releases === null || releases.length === 0
			? null
			: {
					service: model.scriptName,
					spans: Arr.reduce(releases, 0, (acc, release) => acc + release.spanCount),
					errors: Arr.reduce(releases, 0, (acc, release) => acc + release.errorCount),
				}
	const window = model.window
	const markers =
		window === null
			? []
			: deployMarkers(
					releases ?? [],
					toIsoBucket(window.startTime),
					chartBucketSeconds(window.startTime, window.endTime),
				)
	const currentVersion =
		releases === null || releases.length === 0
			? null
			: Option.getOrNull(
					Option.flatMapNullishOr(
						Arr.head(
							Arr.sort(releases, (a: (typeof releases)[number], b: (typeof releases)[number]) =>
								Str.localeCompare(a.firstSeen)(b.firstSeen),
							),
						),
						(release) => release.commitSha,
					),
				)
	return { row, accountName, traced, markers, currentVersion }
}
