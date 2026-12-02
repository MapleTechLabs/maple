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

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
/** A custom role holding `organization:manage`: the permission opens the tab, not the role. */
const ORG_KEEPER: ReadonlyArray<Policy.Permission> = [
	...Policy.grantsOf(["org:analyst"]),
	"organization:manage",
]
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
const ACME = { id: "org_parity", name: "Acme", hasImage: false, region: "us" as const }

describe("/settings Domains grants", () => {
	it.each([
		["an admin", ADMIN],
		["an engineer", ENGINEER],
		["a member", MEMBER],
		["a custom role with organization:manage", ORG_KEEPER],
	] as const)(
		"%s opens Verified domains and its Add domain only with `organization:manage`",
		async (_name, grants) => {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "domains" }),
						)
						s.given(SETTINGS_PAGE_ENTRY, {
							session: sessionOf(grants),
							customer: PLAIN,
							org: ACME,
						})
						const canOpen = Policy.can(grants, "organization:manage")
						const heading = HtmlLocator.role("heading", { name: "Verified domains", level: 1 })
						const add = HtmlLocator.role("button", { name: "Add domain" })
						if (canOpen) {
							s.expect(heading).toExist()
							s.expect(add).toExist()
						} else {
							s.expect(heading).toBeAbsent()
							s.expect(add).toBeAbsent()
							s.expect(HtmlLocator.role("link", { name: "Verified domains" })).toBeAbsent()
						}
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it("Add domain waits in the header until the organization is known", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						SettingsPageNoDeps,
						settingsFixtureProps({ tab: "domains" }),
					)
					s.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(ADMIN), customer: PLAIN, org: null })
					s.expect(Locator.text("Verified domains")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Add domain" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
