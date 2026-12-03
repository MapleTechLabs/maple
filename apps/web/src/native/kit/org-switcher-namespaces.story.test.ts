// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The sidebar switcher's namespace submenu, ported from the Foldkit shell's clerk switcher handling: a pick
// pins the namespace (or all of them), and each opening empties the search and asks for the namespaces.
import { Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { OrgSwitcherLayout, OrgSwitcherNoDeps } from "./OrgSwitcher"
import { OrgSwitcherEvents, OrgSwitcherMessage } from "./org-switcher-messages"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS = {
	id: "shell-clerk-org-switcher",
	memberships: [],
	activeOrgId: "org_acme",
	name: "Acme Inc",
	layout: OrgSwitcherLayout.Sidebar({ imageUrl: "", pinned: null, regionSuffix: "" }),
	namespaceScope: { pinned: null, observed: ["api", "checkout"], isLoading: false },
}

describe("sidebar org switcher namespaces", () => {
	it("a picked namespace is pinned, and All namespaces clears the pin", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(OrgSwitcherNoDeps, PROPS)
				s.send(OrgSwitcherMessage.PickedSubmenuItem({ value: "ns:checkout" })).emitted(
					OrgSwitcherEvents.PickedNamespace({ namespace: "checkout" }),
				)
				s.send(OrgSwitcherMessage.PickedSubmenuItem({ value: "*" })).emitted(
					OrgSwitcherEvents.PickedNamespace({ namespace: null }),
				)
				assert.strictEqual(s.model.namespaceQuery, "")
			}),
		))

	it("each opening empties the search and asks for the namespaces; closing asks nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(OrgSwitcherNoDeps, PROPS)
				s.send(OrgSwitcherMessage.ChangedNamespaceQuery({ value: "che" }))
				assert.strictEqual(s.model.namespaceQuery, "che")
				s.send(OrgSwitcherMessage.ChangedMenuOpen({ open: false }))
				assert.strictEqual(s.model.namespaceQuery, "che")
				s.send(OrgSwitcherMessage.ChangedMenuOpen({ open: true })).emitted(
					OrgSwitcherEvents.OpenedMenu(),
				)
				assert.strictEqual(s.model.namespaceQuery, "")
			}),
		))
})
