// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import { SETTINGS_PAGE_ENTRY, SettingsPageNoDeps } from "../page/SettingsPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
/** A custom role holding `audit_log:read`: the permission opens the tab, not the role. */
const AUDITOR: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:analyst"]), "audit_log:read"]

describe("/settings Audit log grants", () => {
	it.each([
		["an admin", Policy.grantsOf(["org:admin"])],
		["an engineer", Policy.grantsOf(["org:engineer"])],
		["a member", Policy.grantsOf(["org:member"])],
		["a custom role with audit_log:read", AUDITOR],
	] as const)("%s opens the Audit log only with `audit_log:read`", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						SettingsPageNoDeps,
						settingsFixtureProps({ tab: "audit-log" }),
					)
					s.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
					const heading = HtmlLocator.role("heading", { name: "Audit log", level: 1 })
					// The nav row is the tab's button in the settings rail.
					const row = HtmlLocator.role("button", { name: "Audit log" })
					if (Policy.can(grants, "audit_log:read")) {
						s.expect(heading).toExist()
						s.expect(row).toExist()
					} else {
						s.expect(heading).toBeAbsent()
						s.expect(row).toBeAbsent()
					}
				}),
			),
		).resolves.toBeUndefined()
	})
})
