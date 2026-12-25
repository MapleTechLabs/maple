import { Option } from "effect"
import { fromString } from "@/route/url"
import { describe, expect, test } from "vitest"

import {
	AppRoute,
	flaggedRouteRedirect,
	hrefOf,
	routeRedirect,
	scopedRoleRedirect,
	securityRouteRedirect,
	smartAlertsRouteRedirect,
	urlToAppRoute,
} from "./index"

const parse = (path: string) => urlToAppRoute(Option.getOrThrow(fromString(`http://maple.test${path}`)))

describe("routes", () => {
	// The addresses `apps/ai`'s `dashboardPage` calls hand to agents: "Open in Maple".
	test("the links agent tools hand out open the page they name", () => {
		const id = "0199a001-0000-7000-8000-000000000001"
		const window = "startTime=2026-12-01+10%3A00%3A00&endTime=2026-12-01+11%3A00%3A00"
		const search = { startTime: "2026-12-01 10:00:00", endTime: "2026-12-01 11:00:00" }
		expect
			.soft(parse(`/services/check%2Fout?${window}`))
			.toEqual(AppRoute.Service({ serviceName: "check/out", search }))
		expect.soft(parse(`/services/checkout?${window}&environments=%5B%22production%22%5D`)).toEqual(
			AppRoute.Service({
				serviceName: "checkout",
				search: { ...search, environments: ["production"] },
			}),
		)
		expect.soft(parse(`/errors/issues/${id}?${window}`)).toMatchObject({ _tag: "ErrorIssue", search })
		expect
			.soft(parse("/traces/abc?t=2026-12-01+10%3A00%3A00&spanId=def"))
			.toEqual(AppRoute.Trace({ traceId: "abc", search: { t: "2026-12-01 10:00:00", spanId: "def" } }))
		const tagOf = (path: string) => parse(path)._tag
		expect.soft(tagOf("/replays/sess_1")).toBe("Replay")
		expect.soft(tagOf("/agent-sessions/trace%3Aabc")).toBe("AgentSession")
		expect.soft(tagOf("/investigations/inv_1")).toBe("Investigation")
		expect.soft(tagOf(`/alerts/incidents/${id}`)).toBe("AlertIncident")
		expect.soft(tagOf(`/alerts/rules/${id}`)).toBe("AlertRule")
		expect.soft(tagOf(`/dashboards/${id}`)).toBe("Dashboard")
	})

	test("an old `?tab=` link replaces itself with its section's path and keeps its other params", () => {
		const redirectOf = (url: string) => Option.map(routeRedirect(parse(url)), (to) => to.url)
		expect
			.soft(redirectOf("/alerts?tab=rules&status=firing"))
			.toEqual(Option.some("/alerts/rules?status=firing"))
		expect
			.soft(redirectOf("/alerts?tab=%22silences%22&window=mw_1"))
			.toEqual(Option.some("/alerts/silences?window=mw_1"))
		expect.soft(redirectOf("/alerts?tab=oncall")).toEqual(Option.some("/alerts/on-call"))
		expect.soft(redirectOf("/alerts?tab=settings")).toEqual(Option.some("/alerts/routing"))
		expect
			.soft(redirectOf("/alerts?tab=inbox&signal=anomaly"))
			.toEqual(Option.some("/alerts?signal=anomaly"))
		expect.soft(redirectOf("/alerts?tab=overview")).toEqual(Option.some("/alerts"))
		expect
			.soft(routeRedirect(parse("/alerts?tab=uptime")))
			.toEqual(Option.some({ url: "/alerts/uptime", isReplace: true }))
		// A rule's old address (notifications, the apps) opens it under Rules, keeping its tab and window.
		expect
			.soft(redirectOf("/alerts/0199a001-0000-7000-8000-000000000001?tab=history&timePreset=7d"))
			.toEqual(
				Option.some("/alerts/rules/0199a001-0000-7000-8000-000000000001?tab=history&timePreset=7d"),
			)
		expect
			.soft(routeRedirect(parse("/alerts/rules/0199a001-0000-7000-8000-000000000001")))
			.toEqual(Option.none())
		expect.soft(routeRedirect(parse("/alerts?signal=anomaly"))).toEqual(Option.none())
		expect.soft(routeRedirect(parse("/alerts/rules"))).toEqual(Option.none())

		// the anomalies list opens the Alerts Inbox's Anomalies view, carrying a service and status
		expect
			.soft(routeRedirect(parse("/anomalies")))
			.toEqual(Option.some({ url: "/alerts?signal=anomaly", isReplace: true }))
		const narrowed = routeRedirect(
			parse("/anomalies?services=%5B%22checkout%22%5D&status=%22resolved%22"),
		)
		expect.soft(Option.map(narrowed, ({ url }) => parse(url))).toEqual(
			Option.some(
				AppRoute.Alerts({
					search: { signal: "anomaly", serviceName: "checkout", anomalyStatus: "resolved" },
				}),
			),
		)
		// "open" is the view's default, and several services have no one-service filter to land on.
		const several = routeRedirect(parse("/anomalies?services=%5B%22a%22%2C%22b%22%5D&status=%22open%22"))
		expect
			.soft(Option.map(several, ({ url }) => parse(url)))
			.toEqual(Option.some(AppRoute.Alerts({ search: { signal: "anomaly" } })))
		expect
			.soft(routeRedirect(parse("/anomalies/00000000-0000-4000-8000-000000000004")))
			.toEqual(Option.none())

		// every org opens /product-analytics, with no rollout flag on
		for (const path of ["/product-analytics", "/product-analytics?tab=funnels&timePreset=7d"]) {
			expect
				.soft(
					flaggedRouteRedirect(parse(path), {
						llmEvals: false,
						securityPosture: false,
						alertFlows: false,
						deployments: false,
						migrations: false,
					}),
				)
				.toEqual(Option.none())
		}

		// an org outside the llmEvals rollout is sent home from the Evals pages
		for (const path of ["/agent-sessions/evals", "/agent-sessions/evals/faithfulness?failing=true"]) {
			expect
				.soft(
					flaggedRouteRedirect(parse(path), {
						llmEvals: false,
						securityPosture: false,
						alertFlows: false,
						deployments: false,
						migrations: false,
					}),
				)
				.toEqual(Option.some({ url: "/", isReplace: true }))
			expect
				.soft(
					flaggedRouteRedirect(parse(path), {
						llmEvals: true,
						securityPosture: false,
						alertFlows: false,
						deployments: false,
						migrations: false,
					}),
				)
				.toEqual(Option.none())
		}

		// an org outside the migrations rollout is sent home from the migration page
		for (const path of ["/migration", "/migration?view=start"]) {
			const flags = { llmEvals: true, securityPosture: true, alertFlows: true, deployments: true }
			expect
				.soft(flaggedRouteRedirect(parse(path), { ...flags, migrations: false }))
				.toEqual(Option.some({ url: "/", isReplace: true }))
			expect
				.soft(flaggedRouteRedirect(parse(path), { ...flags, migrations: true }))
				.toEqual(Option.none())
		}

		// an org outside the alertFlows rollout is sent home from every Flows page
		const flags = { llmEvals: true, securityPosture: true, deployments: true, migrations: true }
		for (const path of [
			"/alerts/flows",
			"/alerts/flows/new?template=correlated-outage",
			"/alerts/flows/aflow_5hJ2kVtQm8nXcR3yLpWz9A",
			"/alerts/flows/runs/afrun_Bq7cN1vXk2mJ8sRtYw4LpE",
		]) {
			expect
				.soft(flaggedRouteRedirect(parse(path), { ...flags, alertFlows: false }))
				.toEqual(Option.some({ url: "/", isReplace: true }))
			expect
				.soft(flaggedRouteRedirect(parse(path), { ...flags, alertFlows: true }))
				.toEqual(Option.none())
		}
	})

	test("Smart Alerts is not gated by a rollout flag; it only requires telemetry:read", () => {
		{
			const flags = {
				llmEvals: true,
				securityPosture: true,
				alertFlows: true,
				deployments: true,
				migrations: true,
			}
			for (const path of ["/alerts/smart", "/alerts/smart?decision=warn"]) {
				expect.soft(flaggedRouteRedirect(parse(path), flags)).toEqual(Option.none())
			}
		}

		// a role that cannot read telemetry is sent home from /alerts/smart
		for (const path of ["/alerts/smart", "/alerts/smart?decision=warn"]) {
			expect
				.soft(smartAlertsRouteRedirect(parse(path), false))
				.toEqual(Option.some({ url: "/", isReplace: true }))
			expect.soft(smartAlertsRouteRedirect(parse(path), true)).toEqual(Option.none())
		}
		expect.soft(smartAlertsRouteRedirect(parse("/alerts"), false)).toEqual(Option.none())

		{
			// an org outside the deployments rollout is sent home from Review & CI's Deployments tab
			const flags = { llmEvals: true, securityPosture: true, alertFlows: true }
			for (const path of [
				"/code-review/deployments",
				"/code-review/deployments?id=depl_5hJ2kVtQm8nXcR3yLpWz9A",
			]) {
				expect
					.soft(
						flaggedRouteRedirect(parse(path), {
							...flags,
							deployments: false,
							migrations: false,
						}),
					)
					.toEqual(Option.some({ url: "/", isReplace: true }))
				expect
					.soft(
						flaggedRouteRedirect(parse(path), { ...flags, deployments: true, migrations: true }),
					)
					.toEqual(Option.none())
			}
		}
		{
			// the old /deployments path moved under Review & CI and keeps the deploy it named
			expect.soft(routeRedirect(parse("/deployments?id=depl_5hJ2kVtQm8nXcR3yLpWz9A"))).toEqual(
				Option.some({
					url: "/code-review/deployments?id=depl_5hJ2kVtQm8nXcR3yLpWz9A",
					isReplace: true,
				}),
			)
		}
		{
			// every org opens the cost pages, with no rollout flag on
			const off = {
				llmEvals: false,
				securityPosture: false,
				alertFlows: false,
				deployments: false,
				migrations: false,
			}
			for (const path of ["/cost", "/cost?groupBy=region", "/cost/budgets", "/cost/budgets/new"]) {
				expect.soft(flaggedRouteRedirect(parse(path), off)).toEqual(Option.none())
			}
		}

		// the Secrets and Infrastructure as code pages need securityPosture, else open the code audit
		for (const path of ["/security/secrets", "/security/iac"]) {
			expect
				.soft(
					flaggedRouteRedirect(parse(path), {
						llmEvals: false,
						securityPosture: false,
						alertFlows: false,
						deployments: false,
						migrations: false,
					}),
				)
				.toEqual(Option.some({ url: "/security/code", isReplace: true }))
			expect
				.soft(
					flaggedRouteRedirect(parse(path), {
						llmEvals: false,
						securityPosture: true,
						alertFlows: false,
						deployments: false,
						migrations: false,
					}),
				)
				.toEqual(Option.none())
		}

		// every org opens the Cloud findings and their detail, with no rollout flag on
		for (const path of ["/security/cloud?severity=critical", "/security/cloud/finding?id=f-1"]) {
			expect
				.soft(
					flaggedRouteRedirect(parse(path), {
						llmEvals: false,
						securityPosture: false,
						alertFlows: false,
						deployments: false,
						migrations: false,
					}),
				)
				.toEqual(Option.none())
		}
	})

	test("someone who cannot read security is sent home from every Security route", () => {
		const paths = [
			"/security",
			"/security/code",
			"/security/code/findings",
			"/security/code/runs",
			"/security/dependencies",
			"/security/exposure",
			"/security/runtimes",
		]
		for (const path of paths) {
			expect
				.soft(securityRouteRedirect(parse(path), false))
				.toEqual(Option.some({ url: "/", isReplace: true }))
			expect.soft(securityRouteRedirect(parse(path), true)).toEqual(Option.none())
		}
		expect.soft(securityRouteRedirect(parse("/services"), false)).toEqual(Option.none())

		// a role limited to namespaces opens its telemetry pages and its account, and is sent to Services from the rest
		for (const path of [
			"/services",
			"/services/checkout-api",
			"/traces",
			"/traces/4bf92f3577b34da6a3ce929d0e0e4736",
			"/logs",
			"/account",
			"/settings",
			"/status-pages",
			// The plan gate sends an org without a plan here: sending it back would loop.
			"/quick-start",
			"/select-plan",
		]) {
			expect.soft(scopedRoleRedirect(parse(path), true)).toEqual(Option.none())
		}
		for (const path of [
			"/",
			"/metrics",
			"/alerts",
			"/errors",
			"/dashboards",
			"/service-map",
			"/replays",
			"/infra",
			"/cost",
			"/sources",
			"/security",
		]) {
			expect
				.soft(scopedRoleRedirect(parse(path), true))
				.toEqual(Option.some({ url: "/services", isReplace: true }))
			// Every other role opens them.
			expect.soft(scopedRoleRedirect(parse(path), false)).toEqual(Option.none())
		}

		// sign-in round-trips its redirect_url
		const href = hrefOf(AppRoute.SignIn({ search: { redirect_url: "/logs?x=1" } }))
		expect.soft(parse(href)).toMatchObject({ _tag: "SignIn", search: { redirect_url: "/logs?x=1" } })

		// the Security Center's sources, run and finding pages parse to their own routes
		expect.soft(parse("/security/code")._tag).toBe("SecurityCode")
		expect.soft(parse("/security/code/findings?rejected=true")).toMatchObject({
			_tag: "SecurityCodeFindings",
			search: { rejected: true },
		})
		expect.soft(parse("/security/code/runs")._tag).toBe("SecurityCodeRuns")
		expect.soft(parse("/security/exposure")._tag).toBe("SecurityExposure")
		expect.soft(parse("/security/runtimes")._tag).toBe("SecurityRuntimes")
		expect.soft(parse("/security/dependencies")._tag).toBe("SecurityDependencies")
		expect.soft(parse("/security/dependencies?repo=repo_1")).toMatchObject({
			_tag: "SecurityDependencies",
			search: { repo: "repo_1" },
		})
		expect.soft(parse("/security/audit-log?category=credential&outcome=denied")).toMatchObject({
			_tag: "SecurityAuditLog",
			search: { category: "credential", outcome: "denied" },
		})
		expect.soft(parse("/security/detections")._tag).toBe("SecurityDetections")
		const prefilled = parse("/security/detections/new?provider=vercel&action=team.member.role.updated")
		expect.soft(prefilled).toMatchObject({
			_tag: "SecurityDetectionNew",
			search: { provider: "vercel", action: "team.member.role.updated" },
		})
		expect
			.soft(hrefOf(prefilled))
			.toBe("/security/detections/new?provider=vercel&action=team.member.role.updated")
		expect.soft(parse("/security/code/runs/run_9f3c2a1e7b")).toMatchObject({
			_tag: "SecurityRun",
			runId: "run_9f3c2a1e7b",
		})
		const finding = parse("/security/code/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant")
		expect.soft(finding).toMatchObject({ _tag: "SecurityFinding", fingerprint: "exports/tenant" })
		expect
			.soft(hrefOf(finding))
			.toBe("/security/code/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant")

		// the code audit's old links open the same page under /security/code
		const redirectOf = (path: string) => Option.map(routeRedirect(parse(path)), ({ url }) => url)
		expect
			.soft(redirectOf("/security/runs?target=%22tgt_1%22"))
			.toEqual(Option.some(hrefOf(AppRoute.SecurityCodeRuns({ search: { target: "tgt_1" } }))))
		expect
			.soft(redirectOf("/security/runs/run_9f3c2a1e7b"))
			.toEqual(Option.some("/security/code/runs/run_9f3c2a1e7b"))
		expect
			.soft(redirectOf("/security/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant"))
			.toEqual(
				Option.some("/security/code/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant"),
			)
		expect.soft(routeRedirect(parse("/security/code"))).toEqual(Option.none())
		expect.soft(routeRedirect(parse("/security/exposure"))).toEqual(Option.none())
	})

	test("/security opens All findings with the securityPosture rollout, the code audit without it", () => {
		{
			const on = {
				llmEvals: false,
				securityPosture: true,
				alertFlows: false,
				deployments: false,
				migrations: false,
			}
			const off = { ...on, securityPosture: false }
			const urlOf = (path: string, flags: typeof on) =>
				Option.map(flaggedRouteRedirect(parse(path), flags), ({ url }) => url)
			expect.soft(urlOf("/security", on)).toEqual(Option.some("/security/findings"))
			expect.soft(urlOf("/security", off)).toEqual(Option.some("/security/code"))
			expect
				.soft(parse("/security/findings?source=cloud&severity=high"))
				.toEqual(AppRoute.SecurityFindings({ search: { source: "cloud", severity: "high" } }))
			expect.soft(urlOf("/security/findings?source=cloud", on)).toEqual(Option.none())
			// Outside the rollout the path is the code audit's old findings list, with what fits carried over.
			expect.soft(urlOf("/security/findings", off)).toEqual(Option.some("/security/code/findings"))
			expect
				.soft(urlOf("/security/findings?status=%22all%22&q=%22tenant%22&source=%22cloud%22", off))
				.toEqual(
					Option.some(
						hrefOf(AppRoute.SecurityCodeFindings({ search: { status: "all", q: "tenant" } })),
					),
				)
			expect
				.soft(securityRouteRedirect(parse("/security/findings"), false))
				.toEqual(Option.some({ url: "/", isReplace: true }))
		}
		{
			// /security/compliance holds the framework and needs the securityPosture rollout
			const on = {
				llmEvals: false,
				securityPosture: true,
				alertFlows: false,
				deployments: false,
				migrations: false,
			}
			const off = { ...on, securityPosture: false }
			const urlOf = (path: string, flags: typeof on) =>
				Option.map(flaggedRouteRedirect(parse(path), flags), ({ url }) => url)
			expect
				.soft(parse("/security/compliance?framework=%22iso27001%22"))
				.toEqual(AppRoute.SecurityCompliance({ search: { framework: "iso27001" } }))
			expect.soft(urlOf("/security/compliance", on)).toEqual(Option.none())
			expect.soft(urlOf("/security/compliance", off)).toEqual(Option.some("/security/code"))
		}
	})
})
