// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Safesight build: an empty Exposure or Runtimes tab is the on-ramp to sending telemetry
// through a Maple plan. The Maple build keeps its own empty states.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { emptyExposureOf, runtimesOf } from "../../../../lab/security-telemetry-fixture"
import { securityFixtureEnvelope } from "../fixtures"

const NOW = Date.UTC(2026, 9, 31, 14, 32)
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const planLink = HtmlLocator.role("link", { name: /See Maple plans/ })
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

afterEach(() => {
	vi.unstubAllEnvs()
})

/** The page module as a build with this brand and Maple app URL loads it. */
const pageFor = async (brand: string, mapleAppUrl: string) => {
	vi.stubEnv("VITE_BRAND", brand)
	vi.stubEnv("VITE_MAPLE_APP_URL", mapleAppUrl)
	vi.resetModules()
	const { TelemetryPageNoDeps } = await import("./TelemetryPage")
	return TelemetryPageNoDeps
}

const emptyTab = async (
	brand: string,
	tab: "exposure" | "runtimes",
	mapleAppUrl = "https://app.maple.test/",
) => {
	const page = await pageFor(brand, mapleAppUrl)
	return Effect.gen(function* () {
		const s = yield* HtmlScene.make(page, { ...securityFixtureEnvelope("org_acme"), tab })
		s.loaded("clock", NOW)
		if (tab === "exposure") s.loaded("exposure", emptyExposureOf())
		else s.loaded("runtimes", { ...runtimesOf(NOW), runtimes: [] })
		return s
	})
}

describe("telemetry tabs with no telemetry", () => {
	it("in Safesight, Runtimes says what it reads, and offers the Maple plan page as a next step", async () => {
		const scene = await emptyTab("safesight", "runtimes")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene
					s.expect(matching(/end of life.*takes a Maple plan/)).toExist()
					s.expect(planLink).toHaveAttribute("href", "https://app.maple.test/settings/billing")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("in Safesight, Exposure says what it watches for and the same plan it needs", async () => {
		const scene = await emptyTab("safesight", "exposure")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene
					s.expect(matching(/scanners probing your endpoints.*takes a Maple plan/)).toExist()
					s.expect(planLink).toHaveAttribute("href", "https://app.maple.test/settings/billing")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a Safesight build that does not know the Maple app offers no link", async () => {
		const scene = await emptyTab("safesight", "runtimes", "")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene
					s.expect(matching(/takes a Maple plan/)).toExist()
					s.expect(planLink).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("in Maple, both keep their own empty state with no link away", async () => {
		for (const tab of ["exposure", "runtimes"] as const) {
			const scene = await emptyTab("", tab)
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* scene
						s.expect(matching(/takes a Maple plan/)).toBeAbsent()
						s.expect(planLink).toBeAbsent()
					}),
				),
			).resolves.toBeUndefined()
		}
	})
})
