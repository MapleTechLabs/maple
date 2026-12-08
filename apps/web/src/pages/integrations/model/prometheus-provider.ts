import type { V2ScrapeTarget } from "@maple/domain/http/v2"
import { SET_UP } from "./overview"
import { SCRAPE_TARGETS_STATUS_READ } from "./prometheus"
import type { ProviderSummary } from "./provider"
import { scrapeOverview, scrapeStatus } from "./scrape-overview"

export const PROMETHEUS_SUMMARY: ProviderSummary<ReadonlyArray<V2ScrapeTarget>> = {
	id: "prometheus",
	statusRead: SCRAPE_TARGETS_STATUS_READ,
	cardStatus: (_slot, { id, statuses }) =>
		id === "warpstream"
			? { label: "Via Prometheus", variant: "outline" }
			: scrapeStatus(statuses, "prometheus"),
	overview: (_slot, { id, statuses }) =>
		id === "warpstream" ? SET_UP : scrapeOverview(statuses, "prometheus"),
}
