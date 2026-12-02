// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { AppRoute, nativeShellLab, serviceLabPage } from "../service-lab-page"
import {
	RUNTIMES_COMMITS,
	RUNTIMES_DEPENDENCIES,
	RUNTIMES_DEPLOY_AFTER,
	RUNTIMES_DEPLOY_BEFORE,
	RUNTIMES_DEPLOYS,
	RUNTIMES_ISSUES,
	RUNTIMES_NOW,
	RUNTIMES_OPERATIONS,
	RUNTIMES_POINTS,
	RUNTIMES_RELEASES,
	RUNTIMES_RUNTIMES,
	RUNTIMES_SERVICE,
	RUNTIMES_SHIPPED,
	RUNTIMES_SOURCE_MAPS,
	RUNTIMES_USAGE,
	RUNTIMES_WORKLOADS,
	SHA_DEPLOY,
} from "../service-runtimes-fixture"

// `/lab/service-runtimes?item=overview|operations|dependencies|deploy`: the service page (Effect UI)
// for `fleet-api` (Google Cloud Run, no Kubernetes) over one hour, in the real shell; `deploy` opens
// the drawer of the deploy that raised errors. Every read is answered from the fixture.

const ITEMS = ["overview", "operations", "dependencies", "deploy"] as const

export const lab = nativeShellLab("Service runtimes", {
	path: "/lab/service-runtimes",
	items: ITEMS,
	route: AppRoute.Service({ serviceName: RUNTIMES_SERVICE, search: {} }),
	orgId: "org_lab_service_runtimes",
	page: (item) =>
		serviceLabPage(
			RUNTIMES_SERVICE,
			{
				timePreset: "1h",
				tab: item === "operations" || item === "dependencies" ? item : undefined,
				deploy: item === "deploy" ? SHA_DEPLOY : undefined,
			},
			{
				overview: {
					points: RUNTIMES_POINTS,
					releases: RUNTIMES_RELEASES,
					environments: ["production", "staging"],
				},
				operations: RUNTIMES_OPERATIONS,
				issues: RUNTIMES_ISSUES,
				deploys: RUNTIMES_DEPLOYS,
				usage: RUNTIMES_USAGE,
				uptime: { monitors: [], grants: Policy.allPermissions },
				sourceMaps: { maps: RUNTIMES_SOURCE_MAPS, hasMore: false },
				workloads: RUNTIMES_WORKLOADS,
				runtimes: RUNTIMES_RUNTIMES,
				dependencies: RUNTIMES_DEPENDENCIES,
				commits: RUNTIMES_COMMITS,
				deployBefore: RUNTIMES_DEPLOY_BEFORE,
				deployAfter: RUNTIMES_DEPLOY_AFTER,
				shipped: RUNTIMES_SHIPPED,
			},
			RUNTIMES_NOW,
		),
})
