// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { AutomationTab } from "./AutomationTab"
import { ErrorNotifications } from "./ErrorNotifications"
import * as fx from "./fixture-automation"
import { GroupingRules } from "./GroupingRules"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const CUSTOM: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:analyst"]), "error_policy:manage"]
const DENIAL = Policy.denialFor("error_policy:manage").message

const GRANTS = [
	["an admin", ADMIN],
	["a member", MEMBER],
	["a custom role with error_policy:manage", CUSTOM],
] as const

describe("/settings Automation grants", () => {
	it.each(GRANTS)(
		"%s edits the escalation policy only with `error_policy:manage`",
		async (_name, grants) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(AutomationTab, {
							orgId: "org_parity",
							grants,
							nowMs: Date.UTC(2026, 10, 20, 12),
							timeZone: "UTC",
							isKnownMember: true,
						})
						s.loaded("policy", fx.escalationPolicy())
						s.loaded("attempts", fx.escalationAttempts())
						s.loaded("destinations", fx.escalationDestinations())
						const toggle = HtmlLocator.role("switch", { name: "Severity escalation" })
						const save = HtmlLocator.role("button", { name: "Save policy" })
						if (Policy.can(grants, "error_policy:manage")) {
							s.expect(toggle).toHaveAttribute("tabindex", "0")
							s.expect(save).toExist()
						} else {
							s.expect(toggle).toHaveAttribute("aria-disabled", "true")
							s.expect(save).toBeDisabled()
						}
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it.each(GRANTS)("%s edits the grouping rules only with `error_policy:manage`", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(GroupingRules, {
						orgId: "org_parity",
						grants,
						isKnownMember: true,
					})
					s.loaded("rules", fx.groupingRules())
					const add = HtmlLocator.role("button", { name: "Add rule" })
					if (Policy.can(grants, "error_policy:manage")) {
						s.expect(add).toExist()
						s.expect(Locator.text(DENIAL)).toBeAbsent()
					} else {
						s.expect(add).toBeDisabled()
						s.expect(HtmlLocator.role("button", { name: "Save rules" })).toBeDisabled()
						s.expect(Locator.text(DENIAL)).toExist()
					}
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the admin-only note is for known members: a viewer whose role is unknown sees locked rules without it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(GroupingRules, {
						orgId: "org_parity",
						grants: MEMBER,
						isKnownMember: false,
					})
					s.loaded("rules", fx.groupingRules())
					s.expect(HtmlLocator.role("button", { name: "Add rule" })).toBeDisabled()
					s.expect(Locator.text(DENIAL)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each(GRANTS)(
		"%s edits error tracking notifications only with `error_policy:manage`",
		async (_name, grants) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(ErrorNotifications, {
							orgId: "org_parity",
							grants,
							isKnownMember: true,
						})
						s.loaded("policy", fx.errorNotificationPolicy())
						s.loaded("destinations", fx.escalationDestinations())
						const addRoute = HtmlLocator.role("button", { name: "Add environment route" })
						if (Policy.can(grants, "error_policy:manage")) {
							s.expect(addRoute).toExist()
							s.expect(Locator.text(DENIAL)).toBeAbsent()
						} else {
							s.expect(addRoute).toBeDisabled()
							s.expect(
								HtmlLocator.role("button", { name: "Save notification policy" }),
							).toBeDisabled()
							s.expect(Locator.text(DENIAL)).toExist()
						}
					}),
				),
			).resolves.toBeUndefined()
		},
	)
})
