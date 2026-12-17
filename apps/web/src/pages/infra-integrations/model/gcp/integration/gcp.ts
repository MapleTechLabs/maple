import { gcpLogVolume } from "../usage"
import { parseWarehouseDateTime } from "@maple/query-client"
import { getCustomChartTimeSeries } from "@maple/web-data/warehouse/custom-charts"
import { Effect } from "effect"
import { TimeWindow } from "../../../../../data/time-range"
import { IntegrationStatuses } from "../../../../../data/integration-statuses"

/** The hub's Google Cloud status read, which the sidebar shares (`IntegrationStatuses`). */
export const GCP_STATUS_READ = {
	name: "LoadIntegrationsGcpStatus",
	read: (refresh: boolean) => Effect.flatMap(IntegrationStatuses, (statuses) => statuses.gcp({ refresh })),
}

/** What marks a log entry as forwarded by this integration (`GCP_LOG_SOURCE`). */
const GCP_LOG_SOURCE = { key: "maple_ingest_source", value: "gcp-logpush" } as const

/** The 24h log volume this integration forwarded, by severity and hour (shared with the native card). */
export const readLogVolume = (window: TimeWindow) =>
	getCustomChartTimeSeries({
		data: {
			source: "logs",
			metric: "count",
			groupBy: "severity",
			startTime: window.startTime,
			endTime: window.endTime,
			bucketSeconds: 3600,
			filters: { resourceAttributeFilters: [{ ...GCP_LOG_SOURCE, mode: "equals" }] },
		},
	}).pipe(
		Effect.map((response) =>
			gcpLogVolume(
				response.data,
				parseWarehouseDateTime(window.startTime),
				parseWarehouseDateTime(window.endTime),
			),
		),
	)
