import { END_USER_ID_MAX_LENGTH } from "@maple/domain/http"
import { Option, String as Str } from "effect"
import { fromString } from "@/route/url"
import { describe, expect, test } from "vitest"
import { DATA_INTEGRATIONS } from "./data-integrations"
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
	test("search params decode with TanStack's JSON-per-value format", () => {
		const route = parse("/traces?services=%5B%22api%22%5D&hasError=true&timePreset=7d")
		expect(route).toMatchObject({
			_tag: "Traces",
			search: { services: ["api"], hasError: true, timePreset: "7d" },
		})
	})

	test("a Cloud SQL statement peek decodes whether its digits are quoted or not", () => {
		for (const peek of ["8113412291", "%228113412291%22"]) {
			expect(parse(`/infra/gcp/cloudSql/acme%3Aorders-db?peek=${peek}`)).toMatchObject({
				_tag: "InfraGcpResource",
				search: { peek: "8113412291" },
			})
		}
	})

	test("a string param a link wrote unquoted decodes to its text", () => {
		expect(parse("/replays?userId=12345")).toMatchObject({ _tag: "Replays", search: { userId: "12345" } })
		expect(parse("/logs?search=404")).toMatchObject({ _tag: "Logs", search: { search: "404" } })
		expect(parse("/users?q=true")).toMatchObject({ _tag: "Users", search: { q: "true" } })
		expect(parse("/metrics?q=null")).toMatchObject({ _tag: "Metrics", search: { q: "null" } })
		expect(parse("/traces?httpStatusCodes=%5B404%2C%22500%22%5D")).toMatchObject({
			_tag: "Traces",
			search: { httpStatusCodes: ["404", "500"] },
		})
	})

	test("an unquoted id too long or too odd for a number keeps every character", () => {
		// Past 2^53, and exponent form: both would change when read as a number.
		expect(parse("/traces/abc?spanId=9876543210987654321")).toMatchObject({
			_tag: "Trace",
			search: { spanId: "9876543210987654321" },
		})
		expect(parse("/logs?traceId=1e5")).toMatchObject({ _tag: "Logs", search: { traceId: "1e5" } })
		// A span id is 16 hex characters, which can all be digits.
		expect(parse("/agent-sessions/s1?span=1234567890123456")).toMatchObject({
			_tag: "AgentSession",
			search: { span: "1234567890123456" },
		})
		// The one required string param.
		expect(parse("/infra/railway/svc?environmentId=42")).toMatchObject({
			_tag: "InfraRailwayService",
			search: { environmentId: "42" },
		})
	})

	test("a numeric-looking string is written quoted and reads back the same", () => {
		const route = parse("/replays?userId=12345")
		expect(hrefOf(route)).toBe("/replays?userId=%2212345%22")
		expect(parse(hrefOf(route))).toEqual(route)
	})

	test("a number param still reads a number the text does not print back as", () => {
		expect(parse("/replays?durationMin=1e3")).toMatchObject({ search: { durationMin: 1000 } })
		expect(parse("/traces?minDurationMs=1.50")).toMatchObject({ search: { minDurationMs: 1.5 } })
	})

	test("a user page takes any id the API accepts, decoded, and nothing longer", () => {
		// Cloudflare delivers an encoded `%2F` as a real slash, so the id is the rest of the path.
		const route = parse("/users/user/42%20ada")
		expect(route).toMatchObject({ _tag: "UserDetail", userId: "user/42 ada" })
		expect(hrefOf(route)).toBe("/users/user/42%20ada")
		expect(parse("/users/user%2F42%20ada")).toMatchObject({ _tag: "UserDetail", userId: "user/42 ada" })
		expect(parse(`/users/${Str.repeat(END_USER_ID_MAX_LENGTH)("u")}`)._tag).toBe("UserDetail")
		expect(parse(`/users/${Str.repeat(END_USER_ID_MAX_LENGTH + 1)("u")}`)._tag).not.toBe("UserDetail")
	})

	test("path params are percent-decoded and printed back encoded", () => {
		const route = parse("/services/checkout%20api")
		expect(route).toMatchObject({ _tag: "Service", serviceName: "checkout api" })
		expect(hrefOf(route)).toBe("/services/checkout%20api")
	})

	test("uptime routes parse ahead of a rule id and print back", () => {
		expect(parse("/alerts/uptime/new?serviceName=%22api%22")).toMatchObject({
			_tag: "AlertsUptimeNew",
			search: { serviceName: "api" },
		})
		const monitor = parse("/alerts/uptime/upm_abc")
		expect(monitor).toMatchObject({ _tag: "AlertsUptimeMonitor", monitorId: "upm_abc" })
		expect(hrefOf(monitor)).toBe("/alerts/uptime/upm_abc")
	})

	test("SLO routes parse ahead of a rule id and print back", () => {
		expect(parse("/alerts/slos/new?serviceName=%22checkout%22")).toMatchObject({
			_tag: "AlertsSloNew",
			search: { serviceName: "checkout" },
		})
		const slo = parse("/alerts/slos/slo_abc")
		expect(slo).toMatchObject({ _tag: "AlertsSlo", sloId: "slo_abc" })
		expect(hrefOf(slo)).toBe("/alerts/slos/slo_abc")
	})

	test("status page routes parse, the builder ahead of a page id, and print back", () => {
		expect(parse("/status-pages")._tag).toBe("StatusPages")
		expect(parse("/status-pages/new")._tag).toBe("StatusPageNew")
		const route = parse("/status-pages/stp_abc?view=%22settings%22")
		expect(route).toMatchObject({ _tag: "StatusPage", pageId: "stp_abc", search: { view: "settings" } })
		expect(hrefOf(route)).toBe("/status-pages/stp_abc?view=settings")
	})

	test("each Alerts section has its own path, beside the detail pages under it", () => {
		for (const section of ["rules", "uptime", "slos", "silences", "maintenance", "on-call", "routing"]) {
			const route = parse(`/alerts/${section}`)
			expect(route).toMatchObject({ _tag: "AlertsSection", section })
			expect(hrefOf(route)).toBe(`/alerts/${section}`)
		}
		expect(parse("/alerts")._tag).toBe("Alerts")
		expect(hrefOf(parse("/alerts/rules?status=firing"))).toBe("/alerts/rules?status=firing")
		expect(parse("/alerts/uptime/new")._tag).toBe("AlertsUptimeNew")
		expect(parse("/alerts/uptime/mon_1")._tag).toBe("AlertsUptimeMonitor")
		expect(parse("/alerts/slos/slo_1")._tag).toBe("AlertsSlo")
		expect(parse("/alerts/schedules/sch_1")._tag).toBe("AlertsSchedule")
		expect(parse("/alerts/escalation-chains/new")._tag).toBe("AlertsEscalationChainNew")
		expect(parse("/alerts/escalation-chains/esc_1")).toMatchObject({
			_tag: "AlertsEscalationChain",
			chainId: "esc_1",
		})
		expect(parse("/alerts/incidents/inc_1")._tag).toBe("AlertIncident")
		expect(parse("/alerts/create")._tag).toBe("AlertsCreate")
		expect(parse("/alerts/rules/0199a001-0000-7000-8000-000000000001")._tag).toBe("AlertRule")
		expect(parse("/alerts/0199a001-0000-7000-8000-000000000001")._tag).toBe("AlertRuleLegacy")
		expect(parse("/alerts/nope")._tag).toBe("NotFound")
	})

	test("the retired Releases pages send old links to the services and a release to its deploy drawer", () => {
		const redirectOf = (url: string) => Option.map(routeRedirect(parse(url)), (to) => to.url)
		expect(redirectOf("/releases?timePreset=7d&impact=regressed")).toEqual(
			Option.some("/services?timePreset=7d"),
		)
		expect(
			redirectOf(
				"/releases/abc123?service=checkout&environments=%5B%22production%22%5D&timePreset=24h",
			),
		).toEqual(
			Option.some(
				"/services/checkout?deploy=abc123&environments=%5B%22production%22%5D&timePreset=24h",
			),
		)
		// A release link with no window opens on the week the Releases page read by default.
		expect(redirectOf("/releases/abc123?service=checkout")).toEqual(
			Option.some("/services/checkout?deploy=abc123&timePreset=7d"),
		)
		// Without a service there is no page to open the deploy on: the services, in the same window.
		expect(redirectOf("/releases/abc123?timePreset=24h")).toEqual(Option.some("/services?timePreset=24h"))
		expect(routeRedirect(parse("/releases"))).toEqual(Option.some({ url: "/services", isReplace: true }))
	})

	test("a settings tab is a path segment that round-trips with its search", () => {
		const route = parse("/settings/audit-log?outcome=denied")
		expect(route).toMatchObject({ _tag: "Settings", search: { tab: "audit-log", outcome: "denied" } })
		expect(hrefOf(route)).toBe("/settings/audit-log?outcome=denied")
		expect(hrefOf(AppRoute.Settings({ search: {} }))).toBe("/settings")
		expect(parse("/settings")).toEqual(AppRoute.Settings({ search: {} }))
		expect(parse("/settings/nope")._tag).toBe("NotFound")
		expect(parse("/settings/billing/ai-credits")._tag).toBe("BillingAiCredits")
		expect(parse("/settings/ingestion/rules/new")._tag).toBe("IngestRuleNew")
	})

	test("an old settings `?tab=` link moves to the tab's path; a retired tab to its new home", () => {
		const redirectOf = (url: string) => Option.map(routeRedirect(parse(url)), (to) => to.url)
		expect(routeRedirect(parse("/settings?tab=keys"))).toEqual(
			Option.some({ url: "/settings/keys", isReplace: true }),
		)
		expect(redirectOf("/settings?tab=audit-log&outcome=denied")).toEqual(
			Option.some("/settings/audit-log?outcome=denied"),
		)
		expect(redirectOf("/settings?tab=api-keys")).toEqual(Option.some("/settings/keys"))
		expect(redirectOf("/settings?tab=connectors")).toEqual(Option.some("/integrations"))
		expect(redirectOf("/settings?tab=notifications")).toEqual(
			Option.some("/account?tab=email-preferences"),
		)
		expect(redirectOf("/settings?tab=bogus")).toEqual(Option.some("/settings"))
		expect(routeRedirect(parse("/settings/keys"))).toEqual(Option.none())
	})

	test("an old `?tab=` link replaces itself with its section's path and keeps its other params", () => {
		const redirectOf = (url: string) => Option.map(routeRedirect(parse(url)), (to) => to.url)
		expect(redirectOf("/alerts?tab=rules&status=firing")).toEqual(
			Option.some("/alerts/rules?status=firing"),
		)
		expect(redirectOf("/alerts?tab=%22silences%22&window=mw_1")).toEqual(
			Option.some("/alerts/silences?window=mw_1"),
		)
		expect(redirectOf("/alerts?tab=oncall")).toEqual(Option.some("/alerts/on-call"))
		expect(redirectOf("/alerts?tab=settings")).toEqual(Option.some("/alerts/routing"))
		expect(redirectOf("/alerts?tab=inbox&signal=anomaly")).toEqual(Option.some("/alerts?signal=anomaly"))
		expect(redirectOf("/alerts?tab=overview")).toEqual(Option.some("/alerts"))
		expect(routeRedirect(parse("/alerts?tab=uptime"))).toEqual(
			Option.some({ url: "/alerts/uptime", isReplace: true }),
		)
		// A rule's old address (notifications, the apps) opens it under Rules, keeping its tab and window.
		expect(redirectOf("/alerts/0199a001-0000-7000-8000-000000000001?tab=history&timePreset=7d")).toEqual(
			Option.some("/alerts/rules/0199a001-0000-7000-8000-000000000001?tab=history&timePreset=7d"),
		)
		expect(routeRedirect(parse("/alerts/rules/0199a001-0000-7000-8000-000000000001"))).toEqual(
			Option.none(),
		)
		expect(routeRedirect(parse("/alerts?signal=anomaly"))).toEqual(Option.none())
		expect(routeRedirect(parse("/alerts/rules"))).toEqual(Option.none())
	})

	test("the old status page links under Alerts redirect to their own section", () => {
		expect(routeRedirect(parse("/alerts?tab=%22status-pages%22"))).toEqual(
			Option.some({ url: "/status-pages", isReplace: true }),
		)
		expect(routeRedirect(parse("/alerts/status-pages/stp_abc"))).toEqual(
			Option.some({ url: "/status-pages/stp_abc", isReplace: true }),
		)
		expect(routeRedirect(parse("/alerts/status-pages/stp_abc?tab=%22json%22"))).toEqual(
			Option.some({ url: "/status-pages/stp_abc?view=json", isReplace: true }),
		)
		expect(routeRedirect(parse("/alerts/status-pages/stp_abc?tab=%22incidents%22"))).toEqual(
			Option.some({ url: "/status-pages/stp_abc", isReplace: true }),
		)
	})

	test("the anomalies list opens the Alerts Inbox's Anomalies view, carrying a service and status", () => {
		expect(routeRedirect(parse("/anomalies"))).toEqual(
			Option.some({ url: "/alerts?signal=anomaly", isReplace: true }),
		)
		const narrowed = routeRedirect(
			parse("/anomalies?services=%5B%22checkout%22%5D&status=%22resolved%22"),
		)
		expect(Option.map(narrowed, ({ url }) => parse(url))).toEqual(
			Option.some(
				AppRoute.Alerts({
					search: { signal: "anomaly", serviceName: "checkout", anomalyStatus: "resolved" },
				}),
			),
		)
		// "open" is the view's default, and several services have no one-service filter to land on.
		const several = routeRedirect(parse("/anomalies?services=%5B%22a%22%2C%22b%22%5D&status=%22open%22"))
		expect(Option.map(several, ({ url }) => parse(url))).toEqual(
			Option.some(AppRoute.Alerts({ search: { signal: "anomaly" } })),
		)
		expect(routeRedirect(parse("/anomalies/00000000-0000-4000-8000-000000000004"))).toEqual(Option.none())
	})

	test("old anomalies links with a plain or singular service still land on that service", () => {
		const landing = (path: string) => Option.map(routeRedirect(parse(path)), ({ url }) => parse(url))
		const checkout = Option.some(
			AppRoute.Alerts({ search: { signal: "anomaly", serviceName: "demo-api" } }),
		)
		expect(landing("/anomalies?services=demo-api")).toEqual(checkout)
		expect(landing("/anomalies?service=demo-api")).toEqual(checkout)
		// A value it cannot read is dropped: the view opens unfiltered instead of "Page not found".
		expect(landing("/anomalies?services=%7B%22a%22%3A1%7D&status=nope")).toEqual(
			Option.some(AppRoute.Alerts({ search: { signal: "anomaly" } })),
		)
	})

	test("the old Hazel integration link opens the Hazel chat connector", () => {
		expect(routeRedirect(parse("/integrations?integration=hazel"))).toEqual(
			Option.some({ url: "/integrations?integration=chat-hazel", isReplace: true }),
		)
		expect(routeRedirect(parse("/integrations?integration=chat-hazel"))).toEqual(Option.none())
	})

	test("every org opens /product-analytics, with no rollout flag on", () => {
		for (const path of ["/product-analytics", "/product-analytics?tab=funnels&timePreset=7d"]) {
			expect(
				flaggedRouteRedirect(parse(path), {
					llmEvals: false,
					securityPosture: false,
					alertFlows: false,
					deployments: false,
				}),
			).toEqual(Option.none())
		}
	})

	test("an org outside the llmEvals rollout is sent home from the Evals pages", () => {
		for (const path of ["/agent-sessions/evals", "/agent-sessions/evals/faithfulness?failing=true"]) {
			expect(
				flaggedRouteRedirect(parse(path), {
					llmEvals: false,
					securityPosture: false,
					alertFlows: false,
					deployments: false,
				}),
			).toEqual(Option.some({ url: "/", isReplace: true }))
			expect(
				flaggedRouteRedirect(parse(path), {
					llmEvals: true,
					securityPosture: false,
					alertFlows: false,
					deployments: false,
				}),
			).toEqual(Option.none())
		}
	})

	test("an org outside the alertFlows rollout is sent home from every Flows page", () => {
		const flags = { llmEvals: true, securityPosture: true, deployments: true }
		for (const path of [
			"/alerts/flows",
			"/alerts/flows/new?template=correlated-outage",
			"/alerts/flows/aflow_5hJ2kVtQm8nXcR3yLpWz9A",
			"/alerts/flows/runs/afrun_Bq7cN1vXk2mJ8sRtYw4LpE",
		]) {
			expect(flaggedRouteRedirect(parse(path), { ...flags, alertFlows: false })).toEqual(
				Option.some({ url: "/", isReplace: true }),
			)
			expect(flaggedRouteRedirect(parse(path), { ...flags, alertFlows: true })).toEqual(Option.none())
		}
	})

	test("an org outside the Smart Alerts pilot is sent home from /alerts/smart", () => {
		const flags = { llmEvals: true, securityPosture: true, alertFlows: true, deployments: true }
		for (const path of ["/alerts/smart", "/alerts/smart?decision=warn"]) {
			// Self-hosted carries no such flag at all: absent reads as off.
			expect(flaggedRouteRedirect(parse(path), flags)).toEqual(
				Option.some({ url: "/", isReplace: true }),
			)
			expect(flaggedRouteRedirect(parse(path), { ...flags, smartAlertsShadow: false })).toEqual(
				Option.some({ url: "/", isReplace: true }),
			)
			expect(flaggedRouteRedirect(parse(path), { ...flags, smartAlertsShadow: true })).toEqual(
				Option.none(),
			)
		}
	})

	test("a role that cannot read telemetry is sent home from /alerts/smart", () => {
		for (const path of ["/alerts/smart", "/alerts/smart?decision=warn"]) {
			expect(smartAlertsRouteRedirect(parse(path), false)).toEqual(
				Option.some({ url: "/", isReplace: true }),
			)
			expect(smartAlertsRouteRedirect(parse(path), true)).toEqual(Option.none())
		}
		expect(smartAlertsRouteRedirect(parse("/alerts"), false)).toEqual(Option.none())
	})

	test("/alerts/smart is its own route and keeps its decision filter", () => {
		expect(parse("/alerts/smart")).toMatchObject({ _tag: "SmartAlerts", search: {} })
		expect(parse("/alerts/smart?decision=database_review")).toMatchObject({
			_tag: "SmartAlerts",
			search: { decision: "database_review" },
		})
		expect(hrefOf(AppRoute.SmartAlerts({ search: { decision: "held" } }))).toBe(
			"/alerts/smart?decision=held",
		)
	})

	test("an org outside the deployments rollout is sent home from /deployments", () => {
		const flags = { llmEvals: true, securityPosture: true, alertFlows: true }
		for (const path of ["/deployments", "/deployments?id=depl_5hJ2kVtQm8nXcR3yLpWz9A"]) {
			expect(flaggedRouteRedirect(parse(path), { ...flags, deployments: false })).toEqual(
				Option.some({ url: "/", isReplace: true }),
			)
			expect(flaggedRouteRedirect(parse(path), { ...flags, deployments: true })).toEqual(Option.none())
		}
	})

	test("the Flows pages each parse to their own route, not an Alerts section", () => {
		expect(parse("/alerts/flows")._tag).toBe("AlertFlows")
		expect(parse("/alerts/flows/new")._tag).toBe("AlertFlowNew")
		expect(parse("/alerts/flows/runs/afrun_1")).toMatchObject({ _tag: "AlertFlowRun", runId: "afrun_1" })
		expect(parse("/alerts/flows/aflow_1")).toMatchObject({ _tag: "AlertFlow", flowId: "aflow_1" })
	})

	test("the Evals list and an evaluator have their own paths under /agent-sessions", () => {
		expect(parse("/agent-sessions/evals")._tag).toBe("AgentSessionEvals")
		expect(parse("/agent-sessions/evals/answer%20relevance?failing=true")).toMatchObject({
			_tag: "AgentSessionEvaluator",
			name: "answer relevance",
			search: { failing: true },
		})
	})

	test("the budgets list and the budget editor have their own paths under /cost", () => {
		expect(parse("/cost/budgets")._tag).toBe("CostBudgets")
		const prefilled = parse(hrefOf(AppRoute.CostBudgetNew({ search: { provider: ["aws"] } })))
		expect(prefilled).toMatchObject({ _tag: "CostBudgetNew", search: { provider: ["aws"] } })
		expect(parse("/cost/budgets/new?budgetId=abc")).toMatchObject({
			_tag: "CostBudgetNew",
			search: { budgetId: "abc" },
		})
	})

	test("every org opens the cost pages, with no rollout flag on", () => {
		const off = { llmEvals: false, securityPosture: false, alertFlows: false, deployments: false }
		for (const path of ["/cost", "/cost?groupBy=region", "/cost/budgets", "/cost/budgets/new"]) {
			expect(flaggedRouteRedirect(parse(path), off)).toEqual(Option.none())
		}
	})

	test("the Secrets and Infrastructure as code pages need securityPosture, else open the code audit", () => {
		for (const path of ["/security/secrets", "/security/iac"]) {
			expect(
				flaggedRouteRedirect(parse(path), {
					llmEvals: false,
					securityPosture: false,
					alertFlows: false,
					deployments: false,
				}),
			).toEqual(Option.some({ url: "/security/code", isReplace: true }))
			expect(
				flaggedRouteRedirect(parse(path), {
					llmEvals: false,
					securityPosture: true,
					alertFlows: false,
					deployments: false,
				}),
			).toEqual(Option.none())
		}
	})

	test("every org opens the Cloud findings and their detail, with no rollout flag on", () => {
		for (const path of ["/security/cloud?severity=critical", "/security/cloud/finding?id=f-1"]) {
			expect(
				flaggedRouteRedirect(parse(path), {
					llmEvals: false,
					securityPosture: false,
					alertFlows: false,
					deployments: false,
				}),
			).toEqual(Option.none())
		}
	})

	test("a cloud finding keeps an ARN with slashes and colons through its URL", () => {
		const search = {
			connection: "8a3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80",
			region: "us-east-1",
			source: "inspector",
			id: "arn:aws:inspector2:us-east-1:111111111111:finding/0a1b2c",
		}
		expect(parse(hrefOf(AppRoute.SecurityCloudFinding({ search })))).toEqual(
			AppRoute.SecurityCloudFinding({ search }),
		)
		expect(parse("/security/cloud?source=guardduty&q=ssh")).toEqual(
			AppRoute.SecurityCloud({ search: { source: "guardduty", q: "ssh" } }),
		)
	})

	test("a cost view's grouping, order, range and filters survive the URL", () => {
		const search = {
			timePreset: "3mo",
			groupBy: "region",
			sort: "change",
			cloud_service: ["Amazon Elastic Compute Cloud"],
			region: [""],
		} as const
		expect(parse(hrefOf(AppRoute.Cost({ search })))).toEqual(AppRoute.Cost({ search }))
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
			expect(securityRouteRedirect(parse(path), false)).toEqual(
				Option.some({ url: "/", isReplace: true }),
			)
			expect(securityRouteRedirect(parse(path), true)).toEqual(Option.none())
		}
		expect(securityRouteRedirect(parse("/services"), false)).toEqual(Option.none())
	})

	test("a role limited to namespaces opens its telemetry pages and its account, and is sent to Services from the rest", () => {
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
			expect(scopedRoleRedirect(parse(path), true)).toEqual(Option.none())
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
			expect(scopedRoleRedirect(parse(path), true)).toEqual(
				Option.some({ url: "/services", isReplace: true }),
			)
			// Every other role opens them.
			expect(scopedRoleRedirect(parse(path), false)).toEqual(Option.none())
		}
	})

	test("a literal sibling wins over a param route", () => {
		expect(parse("/infra/hosts")._tag).toBe("InfraHosts")
		expect(parse("/alerts/create")._tag).toBe("AlertsCreate")
		expect(parse("/sources/new")._tag).toBe("SourcesNew")
		expect(parse("/sources/src_abc?tab=%22setup%22")).toMatchObject({
			_tag: "Source",
			sourceId: "src_abc",
			search: { tab: "setup" },
		})
	})

	test("sign-in round-trips its redirect_url", () => {
		const href = hrefOf(AppRoute.SignIn({ search: { redirect_url: "/logs?x=1" } }))
		expect(parse(href)).toMatchObject({ _tag: "SignIn", search: { redirect_url: "/logs?x=1" } })
	})

	test("legacy beforeLoad redirects", () => {
		expect(routeRedirect(parse("/developer?tab=ingestion"))).toEqual(
			Option.some({ url: "/settings/ingestion", isReplace: true }),
		)
		expect(routeRedirect(parse("/errors/issues?workflowState=done&severity=all"))).toEqual(
			Option.some({ url: "/errors?view=closed", isReplace: true }),
		)
		expect(routeRedirect(parse("/infra/discover"))).toEqual(
			Option.some({ url: "/infra", isReplace: true }),
		)
	})

	test("index paths with no page of their own redirect; their detail pages still render", () => {
		expect(routeRedirect(parse("/alerts/incidents"))).toEqual(
			Option.some({ url: "/alerts", isReplace: true }),
		)
		expect(routeRedirect(parse("/recommendations"))).toEqual(
			Option.some({ url: "/settings/ingestion", isReplace: true }),
		)
		expect(parse("/alerts/incidents/inc_1")._tag).toBe("AlertIncident")
		expect(parse("/recommendations/rec_1")._tag).toBe("Recommendation")
	})

	test("a data integration's old page opens its step under Sources; chat connectors stay", () => {
		expect(routeRedirect(parse("/integrations?integration=cloudflare"))).toEqual(
			Option.some({ url: "/sources/new?integration=cloudflare", isReplace: true }),
		)
		expect(routeRedirect(parse("/connectors?tab=prometheus"))).toEqual(
			Option.some({ url: "/sources/new?integration=prometheus", isReplace: false }),
		)
		expect(routeRedirect(parse("/integrations?integration=chat-slack"))).toEqual(Option.none())
		for (const integration of DATA_INTEGRATIONS)
			expect(routeRedirect(parse(`/integrations?integration=${integration}`))).toEqual(
				Option.some({ url: `/sources/new?integration=${integration}`, isReplace: true }),
			)
		expect(routeRedirect(parse("/integrations"))).toEqual(Option.none())
	})

	test("the Security Center's sources, run and finding pages parse to their own routes", () => {
		expect(parse("/security/code")._tag).toBe("SecurityCode")
		expect(parse("/security/code/findings?rejected=true")).toMatchObject({
			_tag: "SecurityCodeFindings",
			search: { rejected: true },
		})
		expect(parse("/security/code/runs")._tag).toBe("SecurityCodeRuns")
		expect(parse("/security/exposure")._tag).toBe("SecurityExposure")
		expect(parse("/security/runtimes")._tag).toBe("SecurityRuntimes")
		expect(parse("/security/dependencies")._tag).toBe("SecurityDependencies")
		expect(parse("/security/dependencies?repo=repo_1")).toMatchObject({
			_tag: "SecurityDependencies",
			search: { repo: "repo_1" },
		})
		expect(parse("/security/audit-log?category=credential&outcome=denied")).toMatchObject({
			_tag: "SecurityAuditLog",
			search: { category: "credential", outcome: "denied" },
		})
		expect(parse("/security/detections")._tag).toBe("SecurityDetections")
		const prefilled = parse("/security/detections/new?provider=vercel&action=team.member.role.updated")
		expect(prefilled).toMatchObject({
			_tag: "SecurityDetectionNew",
			search: { provider: "vercel", action: "team.member.role.updated" },
		})
		expect(hrefOf(prefilled)).toBe(
			"/security/detections/new?provider=vercel&action=team.member.role.updated",
		)
		expect(parse("/security/code/runs/run_9f3c2a1e7b")).toMatchObject({
			_tag: "SecurityRun",
			runId: "run_9f3c2a1e7b",
		})
		const finding = parse("/security/code/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant")
		expect(finding).toMatchObject({ _tag: "SecurityFinding", fingerprint: "exports/tenant" })
		expect(hrefOf(finding)).toBe(
			"/security/code/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant",
		)
	})

	test("the code audit's old links open the same page under /security/code", () => {
		const redirectOf = (path: string) => Option.map(routeRedirect(parse(path)), ({ url }) => url)
		expect(redirectOf("/security/runs?target=%22tgt_1%22")).toEqual(
			Option.some(hrefOf(AppRoute.SecurityCodeRuns({ search: { target: "tgt_1" } }))),
		)
		expect(redirectOf("/security/runs/run_9f3c2a1e7b")).toEqual(
			Option.some("/security/code/runs/run_9f3c2a1e7b"),
		)
		expect(
			redirectOf("/security/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant"),
		).toEqual(
			Option.some("/security/code/findings/5ec0a0d1-0000-4000-8000-000000000001/exports%2Ftenant"),
		)
		expect(routeRedirect(parse("/security/code"))).toEqual(Option.none())
		expect(routeRedirect(parse("/security/exposure"))).toEqual(Option.none())
	})

	test("/security opens All findings with the securityPosture rollout, the code audit without it", () => {
		const on = { llmEvals: false, securityPosture: true, alertFlows: false, deployments: false }
		const off = { ...on, securityPosture: false }
		const urlOf = (path: string, flags: typeof on) =>
			Option.map(flaggedRouteRedirect(parse(path), flags), ({ url }) => url)
		expect(urlOf("/security", on)).toEqual(Option.some("/security/findings"))
		expect(urlOf("/security", off)).toEqual(Option.some("/security/code"))
		expect(parse("/security/findings?source=cloud&severity=high")).toEqual(
			AppRoute.SecurityFindings({ search: { source: "cloud", severity: "high" } }),
		)
		expect(urlOf("/security/findings?source=cloud", on)).toEqual(Option.none())
		// Outside the rollout the path is the code audit's old findings list, with what fits carried over.
		expect(urlOf("/security/findings", off)).toEqual(Option.some("/security/code/findings"))
		expect(urlOf("/security/findings?status=%22all%22&q=%22tenant%22&source=%22cloud%22", off)).toEqual(
			Option.some(hrefOf(AppRoute.SecurityCodeFindings({ search: { status: "all", q: "tenant" } }))),
		)
		expect(securityRouteRedirect(parse("/security/findings"), false)).toEqual(
			Option.some({ url: "/", isReplace: true }),
		)
	})

	test("/security/compliance holds the framework and needs the securityPosture rollout", () => {
		const on = { llmEvals: false, securityPosture: true, alertFlows: false, deployments: false }
		const off = { ...on, securityPosture: false }
		const urlOf = (path: string, flags: typeof on) =>
			Option.map(flaggedRouteRedirect(parse(path), flags), ({ url }) => url)
		expect(parse("/security/compliance?framework=%22iso27001%22")).toEqual(
			AppRoute.SecurityCompliance({ search: { framework: "iso27001" } }),
		)
		expect(urlOf("/security/compliance", on)).toEqual(Option.none())
		expect(urlOf("/security/compliance", off)).toEqual(Option.some("/security/code"))
	})

	test("/settings/ingestion keeps supported framework and setupTab params and drops unknown ones", () => {
		expect(parse("/settings/ingestion?framework=browser&setupTab=agent")).toEqual(
			AppRoute.Settings({ search: { tab: "ingestion", framework: "browser", setupTab: "agent" } }),
		)
		expect(parse("/settings/ingestion?framework=bogus&setupTab=unknown")).toEqual(
			AppRoute.Settings({ search: { tab: "ingestion" } }),
		)
	})

	test("an unknown path is NotFound", () => {
		expect(parse("/nope/nope")).toEqual(AppRoute.NotFound({ path: "/nope/nope" }))
	})
})
