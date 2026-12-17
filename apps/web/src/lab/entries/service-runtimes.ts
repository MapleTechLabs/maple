// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { deploymentLinks } from "../deployment-links"
import { DateTime, Number as Num, Array as Arr } from "effect"
import { DEPLOYMENTS_NOW_MS } from "../deployments-fixture"
import * as Policy from "@maple/domain/policy"
import { AppRoute, nativeShellLab, serviceLabPage } from "../service-lab-page"
import {
	RUNTIMES_COMMITS,
	RUNTIMES_DEPENDENCIES,
	RUNTIMES_DEPENDENCIES_KINDS,
	RUNTIMES_DEPENDENCIES_NONE,
	RUNTIMES_DEPLOY_AFTER,
	RUNTIMES_DEPLOY_BEFORE,
	RUNTIMES_DEPLOYS,
	RUNTIMES_ISSUES,
	RUNTIMES_NOW,
	RUNTIMES_OPERATIONS,
	RUNTIMES_POINTS,
	RUNTIMES_RELEASES,
	RUNTIMES_RUNTIME_METRICS,
	RUNTIMES_RUNTIME_ONRAMP,
	RUNTIMES_RUNTIMES,
	RUNTIMES_SERVICE,
	RUNTIMES_SHIPPED,
	RUNTIMES_SOURCE_MAPS,
	RUNTIMES_USAGE,
	RUNTIMES_WORKLOADS,
	SHA_DEPLOY,
} from "../service-runtimes-fixture"

// `/lab/service-runtimes?item=<one of ITEMS>`: the service page (Effect UI)
// for `fleet-api` (Google Cloud Run, no Kubernetes) over one hour, in the real shell; `deploy` opens
// the drawer of the deploy that raised errors, and `runtime-setup` is the Overview before the Go
// runtime instrumentation sends anything. Every read is answered from the fixture.
// `dependencies-kinds` holds one row of every dependency kind, `dependencies-empty` none.

const ITEMS = [
	"overview",
	"operations",
	"dependencies",
	"dependencies-kinds",
	"dependencies-empty",
	"deploy",
	"rollout",
	"runtime-setup",
] as const

const DEPENDENCY_ITEMS = {
	dependencies: RUNTIMES_DEPENDENCIES,
	"dependencies-kinds": RUNTIMES_DEPENDENCIES_KINDS,
	"dependencies-empty": RUNTIMES_DEPENDENCIES_NONE,
} as const

export const lab = deploymentLinks(
	nativeShellLab("Service runtimes", {
		path: "/lab/service-runtimes",
		items: ITEMS,
		route: AppRoute.Service({ serviceName: RUNTIMES_SERVICE, search: {} }),
		orgId: "org_lab_service_runtimes",
		page: (item) => {
			if (item === "rollout") {
				const service = new URLSearchParams(window.location.search).get("service") ?? "shop-api"
				const points = Arr.map(RUNTIMES_POINTS, (point, i) => {
					const recent = i >= 56
					const regression = recent && service === "shop-api"
					return {
						...point,
						bucket: DateTime.formatIso(
							DateTime.makeUnsafe(
								Num.subtract(DEPLOYMENTS_NOW_MS, Num.multiply(Num.subtract(60, i), 60000)),
							),
						),
						errorRate: regression ? 0.037 : 0.0014,
						p95LatencyMs: regression ? 368 : 72,
					}
				})
				const deploys = {
					deploys: [],
					verifyWindowSeconds: 900,
					readUntil: DateTime.formatIso(DateTime.makeUnsafe(DEPLOYMENTS_NOW_MS)),
				}
				return serviceLabPage(
					service,
					{ timePreset: "1h" },
					{
						overview: { points, releases: [], environments: ["production"] },
						issues: [],
						operations: [],
						deploys,
						shipped: deploys,
						usage: RUNTIMES_USAGE,
						workloads: [],
						runtimes: [],
						uptime: { monitors: [], grants: [] },
						sourceMaps: { maps: [], hasMore: false },
					},
					DEPLOYMENTS_NOW_MS,
					{ canReadDeployments: true },
				)
			}
			return serviceLabPage(
				RUNTIMES_SERVICE,
				{
					timePreset: "1h",
					tab: item === "operations" ? item : item in DEPENDENCY_ITEMS ? "dependencies" : undefined,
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
					runtimeMetrics:
						item === "runtime-setup" ? RUNTIMES_RUNTIME_ONRAMP : RUNTIMES_RUNTIME_METRICS,
					dependencies:
						item === "dependencies-kinds" || item === "dependencies-empty"
							? DEPENDENCY_ITEMS[item]
							: RUNTIMES_DEPENDENCIES,
					commits: RUNTIMES_COMMITS,
					deployBefore: RUNTIMES_DEPLOY_BEFORE,
					deployAfter: RUNTIMES_DEPLOY_AFTER,
					shipped: RUNTIMES_SHIPPED,
				},
				RUNTIMES_NOW,
				{ canReadDeployments: true },
			)
		},
	}),
)
