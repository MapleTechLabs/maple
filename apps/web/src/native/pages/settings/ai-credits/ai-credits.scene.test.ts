// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Component } from "@effect/ui"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { AiCreditsPageNoDeps, RetryAiCreditUsage } from "./AiCreditsPage"
import { aiCreditsFixtureProps, aiCreditUsageFixture, emptyFixture } from "./fixtures"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const entered = HtmlScene.make(AiCreditsPageNoDeps, aiCreditsFixtureProps("org_ai"))

describe("AI credits page", () => {
	it("shows code review spend by repository and pull request, and what no model was named on", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered
					s.loaded("usage", aiCreditUsageFixture())
					s.expect(Locator.text("Since Nov 8")).toExist()
					s.expect(Locator.text("Code review by repository")).toExist()
					s.expect(Locator.text("#2210")).toExist()
					s.expect(Locator.text("Reviewed 7×")).toExist()
					s.expect(Locator.text("deepseek/deepseek-v4.1-flash")).toExist()
					s.expect(Locator.text("Unattributed")).toExist()
					s.expect(Locator.text("12 of this cycle's reviews have no recorded cost")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("says nothing was spent rather than drawing empty tables", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered
					s.loaded("usage", emptyFixture())
					s.expect(Locator.text("No AI credits spent this cycle yet")).toExist()
					s.expect(Locator.text("By model")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed read offers a retry that reads again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered
					s.loadFailed("usage", toLoadFailure(new Error("boom")))
					s.expect(Locator.text("Couldn't load your AI credits")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryAiCreditUsage)
					s.resolve(RetryAiCreditUsage, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
