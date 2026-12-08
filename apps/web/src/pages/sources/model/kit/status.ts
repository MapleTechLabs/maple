import type { V2Source } from "@maple/domain/http/v2"

export type SourceStatus = V2Source["health"]["status"]

const LABEL = {
	pending: "Waiting for data",
	healthy: "Receiving",
	stale: "No recent data",
	failing: "Failing",
	paused: "Paused",
	disconnected: "Disconnected",
} as const satisfies Record<SourceStatus, string>

export const sourceStatusLabel = (status: SourceStatus): string => LABEL[status]

/** "1 of 3 unhealthy": a source that stands for several zones or repos, while some of them are not healthy. */
export const rollupLabel = (source: V2Source): string | null => {
	const resources = source.health.resources
	return resources === null || resources.unhealthy === 0 || source.health.status === "healthy"
		? null
		: `${resources.unhealthy} of ${resources.total} unhealthy`
}

/** Worst first, the order the list sorts by (`SOURCE_HEALTH_STATUSES`). */
const STATUS_RANK = {
	disconnected: 0,
	failing: 1,
	stale: 2,
	paused: 3,
	pending: 4,
	healthy: 5,
} as const satisfies Record<SourceStatus, number>

export const statusRank = (source: V2Source): number => STATUS_RANK[source.health.status]

/** Disconnected, failing or stale: something to fix. Paused and waiting are on purpose or new. */
export const needsAttention = (source: V2Source): boolean => statusRank(source) <= STATUS_RANK.stale

/**
 * `showTime` (the default) appends when data last arrived: "Receiving · 2m ago", and for a source
 * that stopped, "No recent data · last data 3h ago" (an integration's reads "last sync").
 */
export type StatusBadgeOptions = Readonly<
	{
		nowMs: number
		className?: string
		/** Leaves "1 of 3 unhealthy" out, for a caller that shows it on its own line. */
		hideRollup?: boolean
	} & ({ showTime: false } | { showTime?: true; timeZone: string })
>
