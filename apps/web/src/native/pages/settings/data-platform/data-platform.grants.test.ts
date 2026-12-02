// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import { SETTINGS_PAGE_ENTRY, SettingsPageNoDeps } from "../page/SettingsPage"
import { byocCustomer } from "./fixture-data-platform"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
/** A custom role holding `warehouse:manage`: the permission opens the tab, not the role. */
const WAREHOUSE: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:member"]), "warehouse:manage"]

const LOCKED = "Needs the Bring your own cloud add-on"

describe("/settings Data platform grants", () => {
	it.each([
		["an admin", Policy.grantsOf(["org:admin"])],
		["an engineer", Policy.grantsOf(["org:engineer"])],
		["a member", Policy.grantsOf(["org:member"])],
		["a custom role with warehouse:manage", WAREHOUSE],
	] as const)(
		"%s opens Data platform only with `warehouse:manage` and the add-on",
		async (_name, grants) => {
			await expect(
				run(
					Effect.gen(function* () {
						const canManage = Policy.can(grants, "warehouse:manage")
						const heading = HtmlLocator.role("heading", { name: "Data platform", level: 1 })
						const withAddOn = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "data-platform" }),
						)
						withAddOn.given(SETTINGS_PAGE_ENTRY, {
							session: sessionOf(grants),
							customer: byocCustomer(),
						})
						if (canManage) {
							withAddOn.expect(heading).toExist()
							withAddOn.expect(Locator.text(LOCKED)).toBeAbsent()
						} else withAddOn.expect(heading).toBeAbsent()
						// Without the add-on, a viewer who may manage the warehouse sees what it needs.
						const without = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "data-platform" }),
						)
						without.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
						if (canManage) without.expect(Locator.text(LOCKED)).toExist()
						else without.expect(Locator.text(LOCKED)).toBeAbsent()
					}),
				),
			).resolves.toBeUndefined()
		},
	)
})
