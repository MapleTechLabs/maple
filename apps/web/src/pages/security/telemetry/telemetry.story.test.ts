// The Foldkit Exposure and Runtimes scene tests, on the Effect UI page: which tab reads what, the
// rail, the empty and loading states, the exposure panels and their floors, the runtimes table and
// its advisories, and Try again.
import type { AttackStage } from "@maple/domain/security-telemetry"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import {
	catchAllExposureOf,
	emptyExposureOf,
	exposureOf,
	runtimesOf,
	SAMPLE_TRACE_ID,
} from "../../../lab/security-telemetry-fixture"
import { AppRoute, hrefOf } from "../../../route"
import { securityFixtureEnvelope } from "../fixtures"
import { breadcrumbsOf, codeCrumbs } from "../sources"
import { type Exposure, runtimeEntries } from "./derive"
import { RetryTelemetry } from "./messages"
import { type TelemetryTab, TelemetryPageNoDeps } from "./TelemetryPage"

const NOW = Date.UTC(2026, 9, 31, 14, 32)
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (tab: TelemetryTab) => ({ ...securityFixtureEnvelope("org_acme"), tab })

const text = (value: string) => Locator.text(value)
/** The innermost elements whose text matches `pattern`. */
const matching = (pattern: RegExp) =>
	Locator.make(`text ${String(pattern)}`, (root) =>
		Arr.filter(
			Locator.elements(root),
			(node) =>
				pattern.test(Locator.textOf(node)) &&
				!Arr.some(Locator.elements(node).slice(1), (child) => pattern.test(Locator.textOf(child))),
		),
	)
const link = (name: string | RegExp) => HtmlLocator.role("link", { name })
/** A Sample trace link to the fixture's trace (phones get a second copy under the service). */
const sampleTrace = Locator.and(
	link("Sample trace"),
	Locator.attr("href", hrefOf(AppRoute.Trace({ traceId: SAMPLE_TRACE_ID, search: {} }))),
)

/** The Exposure tab with the clock and its read answered. */
const withExposure = (data: Exposure = exposureOf(NOW)) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(TelemetryPageNoDeps, props("exposure"))
		s.loaded("clock", NOW)
		s.loaded("exposure", data)
		return s
	})

/** The Runtimes tab with the clock and its read answered. */
const withRuntimes = () =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(TelemetryPageNoDeps, props("runtimes"))
		s.loaded("clock", NOW)
		s.loaded("runtimes", runtimesOf(NOW))
		return s
	})

describe("security telemetry tabs", () => {
	it("each tab reads only its own endpoint, and a tab switch keeps what was read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(TelemetryPageNoDeps, props("exposure"))
					s.loaded("clock", NOW)
					s.loaded("exposure", exposureOf(NOW))
					expect(s.queries.runtimes._tag).toBe("Initial")
					expect(s.queries.runtimes.waiting).toBe(false)
					s.props(props("runtimes"))
					expect(s.queries.runtimes.waiting).toBe(true)
					s.loaded("runtimes", runtimesOf(NOW))
					s.props(props("exposure"))
					expect(s.queries.exposure._tag).toBe("Success")
					expect(s.queries.exposure.waiting).toBe(false)
				}),
			),
		).resolves.toBeUndefined())

	it("while loading, the tab strip shows and the content is busy", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TelemetryPageNoDeps, props("exposure"))
					s.loaded("clock", NOW)
					s.keepPending("exposure")
					s.expect(link(/Exposure/)).toExist()
					s.expect(link(/Runtimes/)).toExist()
					s.expect(text("Probe requests")).toBeAbsent()
					s.expect(text("No scanner traffic in the last 7 days")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the rail links every source to its page and marks the open one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withRuntimes()
					s.expect(HtmlLocator.role("navigation", { name: "Security sources" })).toExist()
					s.expect(link("Code security audit")).toHaveAttribute(
						"href",
						hrefOf(AppRoute.SecurityCode()),
					)
					s.expect(link("Dependencies")).toHaveAttribute(
						"href",
						hrefOf(AppRoute.SecurityDependencies({ search: {} })),
					)
					s.expect(link("Exposure")).toHaveAttribute("href", hrefOf(AppRoute.SecurityExposure()))
					s.expect(link("Runtimes")).toHaveAttribute("aria-current", "page")
					s.expect(link("Exposure")).toHaveAttribute("aria-current", false)
					s.expect(HtmlLocator.role("heading", { name: "Runtimes", level: 1 })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("every Security trail links all but its last crumb, the page itself", () => {
		const trails = [
			breadcrumbsOf("runtimes"),
			breadcrumbsOf("code"),
			breadcrumbsOf("code", "findings"),
			[...codeCrumbs({ label: "Runs", href: "/security/code/runs" }), { label: "Run 7c1e04b2" }],
		]
		Arr.forEach(trails, (trail) => {
			expect(Arr.every(trail.slice(0, -1), (entry) => entry.href !== undefined)).toBe(true)
			expect(trail.at(-1)?.href).toBeUndefined()
		})
	})

	it("no scanner traffic shows the calm empty state", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure(emptyExposureOf())
					s.expect(text("No scanner traffic in the last 7 days")).toExist()
					s.expect(matching(/answered with a success/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("probe paths a service answered head the tab, with a link to a sample trace", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure()
					s.expect(text("2 probe paths answered with a success")).toExist()
					s.expect(sampleTrace).toExist()
					s.expect(text("Secrets and credential files")).toExist()
					s.expect(text("WordPress")).toExist()
					s.expect(text("Named scanners on ordinary paths")).toExist()
					s.expect(text("ZGrab")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a source that ran every stage, or sent an agent's user agent, reads as an attack chain", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure()
					s.expect(text("2 ran an attack chain")).toExist()
					s.expect(text("Attack chain")).toExist()
					s.expect(text("Sweep, Exploit paths, Past a denial")).toExist()
					s.expect(text("ARTEX user agent")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("stages short of a chain show muted, with no badge and no chain count", () => {
		const base = exposureOf(NOW)
		const sweepOnly: ReadonlyArray<AttackStage> = ["sweep"]
		const quiet = {
			...base,
			sources: Arr.map(base.sources, (source) => ({ ...source, stages: sweepOnly, agent: "" })),
		}
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure(quiet)
					s.expect(text("Attack chain")).toBeAbsent()
					s.expect(matching(/ran an attack chain/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a service that answers every probe path is a likely catch-all, not an exposure", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure(catchAllExposureOf(NOW))
					s.expect(text("2 probe paths answered with a success")).toExist()
					s.expect(text("Likely catch-all routes")).toExist()
					s.expect(text("4 of 4 sensitive probe paths answered")).toExist()
					// The catch-all app's 30 answered /.env probes stay out of the category count (120, not 150).
					s.expect(text("150")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("answers only from catch-all routes leave no callout, and the totals say so", () => {
		const data = catchAllExposureOf(NOW)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure({
						...data,
						exposed: Arr.filter(data.exposed, (row) => row.service === "web-app"),
					})
					s.expect(matching(/answered with a success/)).toBeAbsent()
					s.expect(text("1 likely catch-all route")).toExist()
					s.expect(sampleTrace).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a full signature list reads its totals as floors", () => {
		const data = exposureOf(NOW)
		const row = Arr.getUnsafe(data.signatures, 0)
		// Query-only probes count toward both totals. They do not need the
		// per-service catch-all analysis exercised in the routing story.
		const signatures = Array.from({ length: 5000 }, (_, index) => ({
			...row,
			service: `svc-${index}`,
			requests: 1,
			inPath: 0,
			answered: 0,
		}))
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure({ ...data, signatures })
					s.expect(text("5K+")).toExist()
					s.expect(text("5000+")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a full exposed list reads as a floor", () => {
		const data = exposureOf(NOW)
		const row = Arr.getUnsafe(data.exposed, 0)
		const exposed = Array.from({ length: 50 }, (_, index) => ({ ...row, path: `/.env.${index}` }))
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure({ ...data, exposed })
					s.expect(text("50+ probe paths answered with a success")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("traffic with nothing answered shows no exposure callout", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withExposure({ ...exposureOf(NOW), exposed: [] })
					s.expect(matching(/answered with a success/)).toBeAbsent()
					s.expect(text("none answered a sensitive probe")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("runtimes list worst first and explain the services that report no version", () => {
		// A critical CVE outranks an end-of-life date.
		expect(Arr.map(runtimeEntries(runtimesOf(NOW)), (entry) => entry.row.service)).toEqual([
			"payments",
			"checkout-api",
			"scraper",
			"inventory",
			"notifications",
			"search",
			"ledger",
			"realtime",
			"billing-worker",
			"crawler",
			"edge-router",
			// Replaced by its 1.4.4 row: listed last, as history.
			"crawler",
		])
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* withRuntimes()
					s.expect(text("End of life")).toExist()
					s.expect(text("since 2023-09-11 · cycle 16")).toExist()
					s.expect(text("Update available")).toExist()
					s.expect(text("latest 22.11.0")).toExist()
					s.expect(text("Release data unavailable")).toExist()
					s.expect(text("Unrecognized release")).toExist()
					s.expect(text("Not tracked")).toExist()
					s.expect(text("Bun")).toExist()
					s.expect(text("Some services report no runtime version")).toExist()
					s.expect(link("endoflife.date")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("runtime versions with critical or high CVEs list the CVEs and the version that fixes them", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withRuntimes()
					s.expect(text("3 runtime versions to upgrade now")).toExist()
					s.expect(text("Node.js v22.4.0")).toExist()
					s.expect(text("Upgrade to 22.22.0 or later")).toExist()
					s.expect(link("CVE-2025-55130")).toExist()
					s.expect(text("fixed in 22.22.0")).toExist()
					// Node.js 16 is end of life and one of its advisories has no fix in any line it can reach.
					s.expect(text("Upgrade to 18.20.1 or later · 1 without a fix yet")).toExist()
					s.expect(matching(/release line is end of life/)).toExist()
					// Python's only advisory is medium: listed in the table, not as an upgrade to make now.
					s.expect(link("CVE-2025-0938")).toBeAbsent()
					s.expect(text("Medium")).toExist()
					s.expect(text("None known")).toExist()
					// Java's advisory read failed; Python 3.13 was past the read budget.
					s.expect(text("Unavailable")).toExist()
					s.expect(text("Not checked yet")).toExist()
					s.expect(link("OSV.dev")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a version a service upgraded away from shows as replaced, not as an upgrade to make", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withRuntimes()
					s.expect(text("Replaced")).toExist()
					s.expect(text("2 high")).toExist()
					// crawler ran Bun 1.4.0 until three hours ago; only scraper still does.
					s.expect(text("3 runtime versions to upgrade now")).toExist()
					s.expect(text("crawler, scraper")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Bun versions list their GitHub advisories, and runtimes with nothing to look up say Not scanned", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* withRuntimes()
					s.expect(text("Bun 1.4.0")).toExist()
					s.expect(text("Upgrade to 1.4.4 or later")).toExist()
					s.expect(link("CVE-2026-111497")).toHaveAttribute(
						"href",
						"https://github.com/oven-sh/bun/security/advisories/GHSA-663w-cv8g-jj2p",
					)
					// Workers report no runtime version, and Bun posing as Node.js reports Node's.
					s.expect(text("Not scanned")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed read shows the error, and Try again reads it again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(TelemetryPageNoDeps, props("runtimes"))
					s.loaded("clock", NOW)
					s.loadFailed("runtimes", toLoadFailure(new Error("unexpected body")))
					s.expect(text("Couldn't load service runtimes")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryTelemetry)
					s.resolve(RetryTelemetry, Component.noop)
					s.loaded("runtimes", runtimesOf(NOW))
					s.expect(text("Couldn't load service runtimes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
