// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { FIXTURE_UUID, recommendationFixture } from "./fixtures"
import { RecommendationPageNoDeps } from "./RecommendationPage"

// With a session (Clerk), the page's controls follow the session's grants.
const props = { recommendationKey: FIXTURE_UUID, orgId: "org_grants", timeZone: "UTC", requiresSession: true }
const ANALYST = Policy.grantsOf(["org:analyst"])

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("recommendation page grants", () => {
	it("an analyst reads an open recommendation with Apply and Dismiss locked", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RecommendationPageNoDeps, props)
					s.given(
						{ busy: null, nowMs: 0 },
						{ list: [recommendationFixture("rename", "open")], grants: ANALYST },
					)
					s.expect(HtmlLocator.role("button", { name: "Apply mapping" })).toBeDisabled()
					s.expect(HtmlLocator.role("button", { name: "Dismiss recommendation" })).toBeDisabled()
					s.expect(
						HtmlLocator.role("group", {
							name: Policy.denialFor("recommendations:triage").message,
						}),
					).toExist()
					s.expect(
						HtmlLocator.role("group", {
							name: Policy.denialFor("attribute_mappings:manage").message,
						}),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst reads a dismissed recommendation with Reopen locked", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RecommendationPageNoDeps, props)
					s.given(
						{ busy: null, nowMs: 0 },
						{ list: [recommendationFixture("rename", "dismissed")], grants: ANALYST },
					)
					s.expect(HtmlLocator.role("button", { name: "Reopen recommendation" })).toBeDisabled()
					s.expect(
						HtmlLocator.role("group", {
							name: Policy.denialFor("recommendations:triage").message,
						}),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer's controls stay live", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RecommendationPageNoDeps, props)
					s.given(
						{ busy: null, nowMs: 0 },
						{
							list: [recommendationFixture("rename", "open")],
							grants: Policy.grantsOf(["org:engineer"]),
						},
					)
					s.expect(HtmlLocator.role("button", { name: "Apply mapping" })).toBeDisabled(false)
					s.expect(HtmlLocator.role("button", { name: "Dismiss recommendation" })).toBeDisabled(
						false,
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})
