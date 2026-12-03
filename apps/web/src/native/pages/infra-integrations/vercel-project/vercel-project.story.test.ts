// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/vercel/$projectId` draws and asks for, ported from the Foldkit page's scene tests.
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { VercelIntegrationStatus } from "@maple/domain/http"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Option, type Scope, String as Str } from "effect"
import { assert, describe, expect, it, vi } from "vitest"
import {
	VERCEL_ALL_DRAINS_STATUS,
	VERCEL_API_DEPLOYMENTS,
	VERCEL_EMPTY_AI_GATEWAY,
	VERCEL_STATUS,
} from "../../../../lab/vercel-infra-fixtures"
import { orgId, PROJECT_STATES, type ProjectAnswers } from "./fixture-data"
import { vercelProjectFixtureLayer, vercelProjectFixtureProps } from "./fixtures"
import { argsText, drawn, enabledReads, listed, navigatedTo, readsFor, retried } from "./story-helpers"
import {
	breadcrumbsOf,
	factsOf,
	VercelProjectMessage as Msg,
	VercelProjectPageNoDeps,
} from "./VercelProjectPage"

// The lab's Vercel fixtures read the clock when loaded: pin it first.
vi.hoisted(() => {
	vi.useFakeTimers({ toFake: ["Date"] })
	vi.setSystemTime(Date.UTC(2026, 9, 1, 12))
})

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const sorted = (reads: ReadonlyArray<string>) => Arr.sort(reads, Str.Order)
const RAIL = ["deployments", "projects", "functions", "dependencies"]
const withRail = (...reads: ReadonlyArray<string>) => sorted([...RAIL, ...reads])

/** A parity state drawn on the server, charts and all: the strips' Mounts don't run there. */
const html = (name: string, more: ProjectAnswers = {}) => {
	const found = Option.getOrElse(
		Option.map(
			Arr.findFirst(PROJECT_STATES, ([state]) => state === name),
			([, answers]) => answers,
		),
		(): ProjectAnswers => ({}),
	)
	const answers = { ...found, ...more }
	return componentHtml(
		VercelProjectPageNoDeps,
		vercelProjectFixtureProps(orgId, answers),
		vercelProjectFixtureLayer(answers),
	)
}

const tracesOff = new VercelIntegrationStatus({ ...VERCEL_STATUS, tracesEnabled: false })

describe("vercel project", () => {
	it("reads what each tab shows, beside the rail's reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.deepStrictEqual(
						sorted(yield* readsFor({}, VERCEL_STATUS)),
						withRail("breakdown", "detail", "latency", "buckets"),
					)
					assert.deepStrictEqual(
						sorted(yield* readsFor({ tab: "functions" }, VERCEL_STATUS)),
						withRail("functionSeries"),
					)
					assert.deepStrictEqual(
						sorted(yield* readsFor({ tab: "builds" }, VERCEL_STATUS)),
						withRail(),
					)
					assert.deepStrictEqual(
						sorted(yield* readsFor({ tab: "users" }, VERCEL_ALL_DRAINS_STATUS)),
						withRail("speedInsights", "webAnalytics"),
					)
					assert.deepStrictEqual(
						sorted(yield* readsFor({ tab: "aiGateway" }, VERCEL_STATUS)),
						withRail("aiGateway"),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("opens the tab that took in a retired one", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.deepStrictEqual(
						yield* readsFor({ tab: "dependencies" }, VERCEL_STATUS),
						yield* readsFor({ tab: "functions" }, VERCEL_STATUS),
					)
					assert.deepStrictEqual(
						yield* readsFor({ tab: "speedInsights" }, VERCEL_ALL_DRAINS_STATUS),
						yield* readsFor({ tab: "users" }, VERCEL_ALL_DRAINS_STATUS),
					)
					assert.deepStrictEqual(
						yield* readsFor({ tab: "webAnalytics" }, VERCEL_ALL_DRAINS_STATUS),
						yield* readsFor({ tab: "users" }, VERCEL_ALL_DRAINS_STATUS),
					)
					const s = yield* drawn({ search: { tab: "dependencies" } })
					s.expect(HtmlLocator.role("link", { name: /^Functions/ })).toHaveAttribute(
						"aria-current",
						"page",
					)
					s.expect(HtmlLocator.role("link", { name: "Open in the service map" })).toHaveAttribute(
						"href",
						"/service-map?focusService=api&timePreset=24h",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("never reads a drain that is off, and its section says how to turn it on", () =>
		expect(
			run(
				Effect.gen(function* () {
					assert.deepStrictEqual(
						sorted(yield* readsFor({}, tracesOff)),
						sorted(["deployments", "projects", "breakdown", "detail", "buckets"]),
					)
					assert.deepStrictEqual(
						sorted(yield* readsFor({ tab: "users" }, VERCEL_STATUS)),
						withRail(),
					)
					const s = yield* drawn({ search: { tab: "users" }, status: VERCEL_STATUS })
					s.expect(Locator.text("Speed Insights is off")).toExist()
					s.expect(Locator.text("Web Analytics is off")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("says a failed status read in the rail instead of loading forever", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ statusFails: true })
					s.expect(Locator.text("Couldn't load the Vercel connection")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("names the project from the inventory; its id stands in until then", () => {
		expect(factsOf("prj_api", null, null).title).toBe("prj_api")
		expect(factsOf("prj_api", VERCEL_ALL_DRAINS_STATUS, null).title).toBe("api")
		expect(breadcrumbsOf("api")).toEqual([
			{ label: "Infrastructure", href: "/infra" },
			{ label: "Vercel", href: "/infra/vercel" },
			{ label: "api" },
		])
	})

	it("shows the breakdown, the error logs, the rail and the project's links on the traffic tab", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.expect(HtmlLocator.role("heading", { name: "api" })).toExist()
					s.expect(HtmlLocator.role("link", { name: "service api" })).toHaveAttribute(
						"href",
						"/services/api?timePreset=24h",
					)
					s.expect(Locator.text("/api/checkout")).toExist()
					s.expect(Locator.text("(none)")).toExist()
					// Errors are grouped by pattern; each keeps its newest line and links to it.
					s.expect(
						Locator.text("Error: connect ETIMEDOUT <ip>:5432 at TCPConnectWrap.afterConnect"),
					).toExist()
					s.expect(Locator.text("Error: connect ETIMEDOUT 10.0.4.12:5432")).toExist()
					s.expect(
						HtmlLocator.role("link", { name: /^Newest trace: Error: connect ETIMEDOUT/ }),
					).toHaveAttribute("href", "/traces/4bf92f3577b34da6a3ce929d0e0e4736")
					s.expect(HtmlLocator.role("link", { name: /^Logs: START RequestId/ })).toHaveAttribute(
						"href",
						"/logs?severities=%5B%22ERROR%22%2C%22FATAL%22%5D&attrs=%5B%22res%3Avercel.project.id%3Dprj_api%22%5D&search=%5BGET%5D+%2Fapi%2Fquote%3Fpage%3D&timePreset=24h",
					)
					// A pattern whose newest line carried no trace has no trace link.
					s.expect(
						HtmlLocator.role("link", { name: /^Newest trace: START RequestId/ }),
					).toBeAbsent()
					s.expect(Locator.text("Slowest functions")).toExist()
					s.expect(Locator.text("/api/products/[id]")).toExist()
					s.expect(Locator.text("api.stripe.com")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Traces" })).toHaveAttribute(
						"href",
						"/traces?whereClause=resource.vercel.projectId+%3D+%22prj_api%22&timePreset=24h",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("draws the traffic strips, and a callout for a deploy the 5xx rate jumped after", async () => {
		const loaded = await html("loaded")
		expect(loaded).toContain("Cold starts")
		expect(loaded).toMatch(/5xx rose to .+ after apiz39f/)
		expect(loaded).toContain("Open traces")
		const without = await html("loaded", {
			deployments: { ok: Arr.filter(VERCEL_API_DEPLOYMENTS, (d) => d.id !== "api-z3") },
		})
		expect(without).not.toContain("5xx rose to")
	})

	it("writes the breakdown's grouping and status narrowing to the URL, and only the breakdown follows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					s.send(Msg.ClickedBreakdownBy({ by: "host" }))
					assert.strictEqual(navigatedTo(s), "/infra/vercel/prj_api?by=host")
					const before = argsText(s, "buckets")
					const byHost = yield* listed({ search: { by: "host" } })
					assert.include(argsText(byHost, "breakdown"), '"dimension":"host"')
					assert.strictEqual(argsText(byHost, "buckets"), before)
					const narrowed = yield* drawn({ search: { status: "5xx" } })
					narrowed.expect(HtmlLocator.role("button", { name: "Remove status = 5xx" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("lists routes with their cold starts on the functions tab, then the hosts they call", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ search: { tab: "functions" } })
					s.expect(Locator.text("every invocation")).toExist()
					s.expect(Locator.text("15% · 18.2K")).toExist()
					s.expect(HtmlLocator.role("button", { name: /^\/api\/checkout/ })).toHaveAttribute(
						"aria-pressed",
						"false",
					)
					s.expect(HtmlLocator.role("heading", { name: "Dependencies" })).toExist()
					expect(yield* Effect.promise(() => html("functions"))).toContain("Init time")
				}),
			),
		).resolves.toBeUndefined())

	it("narrows the charts to a route's row, and again (or its chip) goes back to every route", () =>
		expect(
			run(
				Effect.gen(function* () {
					const all = yield* listed({ search: { tab: "functions" } })
					all.send(Msg.ClickedFunctionRoute({ route: "/api/checkout" }))
					assert.strictEqual(
						navigatedTo(all),
						"/infra/vercel/prj_api?tab=functions&route=%2Fapi%2Fcheckout",
					)
					const picked = yield* listed({ search: { tab: "functions", route: "/api/checkout" } })
					// The series read carries the route, so the charts show that route alone.
					assert.include(argsText(picked, "functionSeries"), "/api/checkout")
					assert.notInclude(argsText(all, "functionSeries"), "/api/checkout")
					picked.send(Msg.ClickedFunctionRoute({ route: "/api/checkout" }))
					assert.strictEqual(navigatedTo(picked), "/infra/vercel/prj_api?tab=functions")
					picked.send(Msg.ClickedFunctionRoute({ route: null }))
					assert.strictEqual(navigatedTo(picked), "/infra/vercel/prj_api?tab=functions")
					const view = yield* drawn({ search: { tab: "functions", route: "/api/checkout" } })
					view.expect(Locator.text("route = /api/checkout")).toExist()
					view.expect(HtmlLocator.role("button", { name: /^\/api\/checkout/ })).toHaveAttribute(
						"aria-pressed",
						"true",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("narrows the charts to invocations that called a dependency's host, alongside a route", () =>
		expect(
			run(
				Effect.gen(function* () {
					const search = {
						tab: "functions",
						route: "/api/checkout",
						host: "api.stripe.com",
					} as const
					const picked = yield* listed({ search })
					assert.include(argsText(picked, "functionSeries"), "api.stripe.com")
					assert.include(argsText(picked, "functionSeries"), "/api/checkout")
					picked.send(Msg.ClickedDependencyHost({ host: "api.stripe.com" }))
					assert.strictEqual(
						navigatedTo(picked),
						"/infra/vercel/prj_api?tab=functions&route=%2Fapi%2Fcheckout",
					)
					const view = yield* drawn({ search })
					view.expect(Locator.text("route = /api/checkout")).toExist()
					view.expect(Locator.text("calls api.stripe.com")).toExist()
					view.expect(HtmlLocator.role("button", { name: /^api\.stripe\.com/ })).toHaveAttribute(
						"aria-pressed",
						"true",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("narrows the traffic tab to a breakdown row's value; again, or its chip, goes back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const all = yield* listed()
					all.send(Msg.ClickedBreakdownRow({ value: "/api/cart" }))
					assert.strictEqual(
						navigatedTo(all),
						"/infra/vercel/prj_api?filterBy=path&filterValue=%2Fapi%2Fcart",
					)
					const search = { filterBy: "path", filterValue: "/api/cart" } as const
					const filtered = yield* listed({ search })
					// The request series and the breakdown carry the filter; latency (from traces) is not read.
					assert.include(argsText(filtered, "buckets"), "/api/cart")
					assert.include(argsText(filtered, "breakdown"), "/api/cart")
					assert.notInclude(enabledReads(filtered), "latency")
					filtered.send(Msg.ClickedBreakdownRow({ value: "/api/cart" }))
					assert.strictEqual(navigatedTo(filtered), "/infra/vercel/prj_api")
					filtered.send(Msg.ClickedBreakdownRow({ value: null }))
					assert.strictEqual(navigatedTo(filtered), "/infra/vercel/prj_api")
					const view = yield* drawn({ search })
					view.expect(Locator.text("Path = /api/cart")).toExist()
					view.expect(HtmlLocator.role("button", { name: /^\/api\/cart/ })).toHaveAttribute(
						"aria-pressed",
						"true",
					)
					expect(yield* Effect.promise(() => html("loaded", { search }))).not.toContain(
						"Latency p95",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("shows each build's time, why a failed one stopped, and the rail's build history", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ search: { tab: "builds" } })
					s.expect(Locator.text("Batch the order writes")).toExist()
					s.expect(Locator.text('BUILD_FAILED: Command "vite build" exited with 1')).toExist()
					s.expect(Locator.text("· 1 failed")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("breaks Speed Insights and Web Analytics down for the project", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ search: { tab: "users" } })
					s.expect(Locator.text("/products/[slug]")).toExist()
					s.expect(Locator.text("https://news.ycombinator.com")).toExist()
					// Each vital has a question mark beside it that explains it on hover.
					const lcp =
						"Largest Contentful Paint: how long until the main content of the page shows up."
					const hints = s.all(HtmlLocator.role("img", { name: lcp }))
					// The vitals' tiles and both tables' heads.
					assert.strictEqual(hints.length, 3)
					assert.isTrue(Arr.every(hints, (hint) => hint.attrs?.["data-tooltip"] === lcp))
				}),
			),
		).resolves.toBeUndefined())

	it("narrows real users by a route, device, page, referrer or country row, each section on its own", () =>
		expect(
			run(
				Effect.gen(function* () {
					const users = yield* listed({ search: { tab: "users" } })
					users.send(Msg.ClickedVitalsRow({ by: "route", value: "/products/[slug]" }))
					assert.strictEqual(
						navigatedTo(users),
						"/infra/vercel/prj_api?tab=users&vitalsBy=route&vitalsValue=%2Fproducts%2F%5Bslug%5D",
					)
					const search = {
						tab: "users",
						vitalsBy: "device",
						vitalsValue: "mobile",
						visitsBy: "country",
						visitsValue: "DE",
					} as const
					const narrowed = yield* listed({ search })
					assert.include(argsText(narrowed, "speedInsights"), "mobile")
					assert.notInclude(argsText(narrowed, "speedInsights"), "DE")
					assert.include(argsText(narrowed, "webAnalytics"), "DE")
					assert.notInclude(argsText(narrowed, "webAnalytics"), "mobile")
					narrowed.send(Msg.ClickedVisitsRow({ by: "country", value: null }))
					assert.strictEqual(
						navigatedTo(narrowed),
						"/infra/vercel/prj_api?tab=users&vitalsBy=device&vitalsValue=mobile",
					)
					const view = yield* drawn({ search })
					view.expect(Locator.text("device = mobile")).toExist()
					view.expect(Locator.text("country = DE")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("says a failed read in its tab, and its Try again asks only it again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const failing = ["buckets", "detail", "breakdown"] as const
					const view = yield* drawn({ failing })
					view.expect(Locator.text("Couldn't load this project's requests")).toExist()
					view.expect(Locator.text("Couldn't load error logs")).toExist()
					view.expect(Locator.text("Couldn't load the Path breakdown")).toExist()
					const s = yield* listed({ failing })
					s.send(Msg.ClickedRetry({ slots: ["projects", "buckets", "latency"] }))
					assert.strictEqual(retried(s), "projects,buckets,latency")
					s.send(Msg.ClickedRetry({ slots: ["breakdown"] }))
					assert.strictEqual(retried(s), "breakdown")
				}),
			),
		).resolves.toBeUndefined())

	it("says what makes AI Gateway requests show up for a project with none", async () => {
		expect(await html("ai-gateway", { aiGateway: { ok: VERCEL_EMPTY_AI_GATEWAY } })).toContain(
			"Requests through AI Gateway appear here",
		)
	})
})
