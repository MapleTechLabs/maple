// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute, nativeShellLab, serviceLabPage } from "../service-lab-page"
import {
	LAB_API_OVERVIEW,
	LAB_ENDPOINT_DETAILS,
	LAB_ENDPOINT_SERIES,
	LAB_ENDPOINTS,
	LAB_NOW,
	LAB_STATUS_ROWS,
} from "../service-api-fixture"

// `/lab/service-api?item=table|endpoint|failed`: the service page's API tab (Effect UI) over 12 hours
// of the ingest service, in the real shell; `endpoint` opens the POST /v1/traces drawer, `failed`
// fails the endpoints read. Reads are answered from the fixture, nothing leaves the tab.

const ITEMS = ["table", "endpoint", "failed"] as const

/** The build running at the window start, then one deploy at 11:41 (the first is the baseline). */
const RELEASES = [
	{ bucket: "2026-10-24T03:00:00.000Z", commitSha: "a81d0c4", count: 400, errorCount: 0 },
	{ bucket: "2026-10-24T11:41:00.000Z", commitSha: "3f9c21a", count: 120, errorCount: 0 },
]

export const lab = nativeShellLab("Service API tab", {
	path: "/lab/service-api",
	items: ITEMS,
	route: AppRoute.Service({ serviceName: "ingest", search: { tab: "api" } }),
	orgId: "org_lab_service_api",
	page: (item) =>
		serviceLabPage(
			"ingest",
			{ tab: "api", endpoint: item === "endpoint" ? "POST /v1/traces" : undefined },
			{
				overview: { points: [], releases: RELEASES, environments: ["production"] },
				endpoints: item === "failed" ? "failed" : LAB_ENDPOINTS,
				apiOverview: LAB_API_OVERVIEW,
				endpointSeries: LAB_ENDPOINT_SERIES,
				statusBreakdown: LAB_STATUS_ROWS,
				endpointDetails: LAB_ENDPOINT_DETAILS,
			},
			LAB_NOW,
		),
})
