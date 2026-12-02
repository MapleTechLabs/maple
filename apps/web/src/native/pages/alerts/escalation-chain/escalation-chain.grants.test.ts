// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { chainDestinationUuid } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { ENTRY_MODEL, menuIdOf } from "./def"
import { EscalationChainPageNoDeps } from "./EscalationChainPage"
import { chainFixtureProps } from "./fixtures"
import { button, CHAIN_1, given, run, text } from "./scene"

// Changing a chain needs `oncall:manage`; the editor follows the session's grants.
const DENIAL = Policy.denialFor("oncall:manage").message

describe("escalation chain grants", () => {
	it.each([
		["an analyst", Policy.grantsOf(["org:analyst"])],
		["a member", Policy.grantsOf(["org:member"])],
	])("%s reads the chain and its rules, and can change nothing", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants, existing: CHAIN_1 })
					s.expect(text(DENIAL)).toExist()
					s.expect(text("Slack #alerts-api")).toExist()
					s.expect(text("Used by 2 rules")).toExist()
					s.expect(HtmlLocator.label("Name")).toBeDisabled()
					s.expect(button("Save chain")).toBeAbsent()
					s.expect(button("Delete chain")).toBeDisabled()
					s.expect(HtmlLocator.role("group", { name: DENIAL })).toExist()
					// The step menu stays, its items disabled with who can use them.
					s.expect(button("Actions for step 1")).toExist()
					s.expect(button("Add a step after step 1")).toBeAbsent()
					s.expect(button("Stop notifying Slack #alerts-api on step 1")).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: "Back to routing" })).toExist()
					// The update holds the same line as the view: a pick or an action changes nothing.
					s.childEmit(Menu, menuIdOf("actions", "s0"), MenuEvents.SelectedItem({ value: "remove" }))
					expect(s.pending).toHaveLength(0)
					s.expect(button("Actions for step 3")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member opening a new chain is told who can make one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: Policy.grantsOf(["org:member"]) })
					s.expect(text(DENIAL)).toExist()
					s.expect(button("Create chain")).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: "Back to routing" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer may create, pick targets and save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text(DENIAL)).toBeAbsent()
					s.expect(button("Create chain")).toBeDisabled(false)
					s.childEmit(
						Menu,
						menuIdOf("targets", "s0"),
						MenuEvents.SelectedItem({ value: `destination:${chainDestinationUuid(1)}` }),
					)
					s.expect(button("Stop notifying Slack #alerts-api on step 1")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("nothing can be saved or changed until the session says who the viewer is", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(EscalationChainPageNoDeps, chainFixtureProps(ORG, {}))
					s.given(ENTRY_MODEL, {})
					for (const name of ["grants", "members", "schedules", "destinations", "rules"] as const)
						s.keepPending(name)
					s.expect(button("Create chain")).toBeAbsent()
					s.expect(text(DENIAL)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
