// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { populatedChains } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { populatedWindows } from "../../../../page/alerts/shared/maintenance-test-fixtures"
import { ruleId } from "../../../../page/kit/alert-test-rows"
import { GatedMenuEntries } from "../../../kit/GatedControl"
import { button, given, link, run } from "./scene"
import { ANALYST, LOADED, MEMBER } from "./states"

const locked = (permission: Policy.Permission) =>
	HtmlLocator.role("group", { name: Policy.denialFor(permission).message })

const ROW_MENU: ReadonlyArray<MenuEntry<string>> = [
	{ _tag: "Item", value: "open", label: "Open rule" },
	{ _tag: "Item", value: "edit", label: "Edit" },
	{ _tag: "Separator" },
	{ _tag: "Item", value: "delete", label: "Delete", variant: "destructive" },
]

describe("alerts hub grants", () => {
	it("a row menu keeps every item for a viewer who holds the permission", () => {
		expect(
			GatedMenuEntries({ grants: Policy.grantsOf(["org:engineer"]) }, "alerts:manage", ROW_MENU),
		).toEqual(ROW_MENU)
	})

	it("a row menu disables its changes for a viewer without the permission, saying why, and keeps the read-only ones", () => {
		const entries = GatedMenuEntries(MEMBER_GRANTS, "oncall:manage", ROW_MENU, ["open"])
		const reason = Policy.denialFor("oncall:manage").message
		expect(entries).toEqual([
			ROW_MENU[0],
			{ ...ROW_MENU[1], isDisabled: true, tooltip: { content: [reason] } },
			ROW_MENU[2],
			{ ...ROW_MENU[3], isDisabled: true, tooltip: { content: [reason] } },
		])
	})

	it("a member reads every section with its create action locked, saying who can use it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const inbox = yield* given({ ...LOADED, grants: MEMBER })
					inbox.expect(button("New rule")).toBeDisabled()
					inbox.expect(locked("alerts:manage")).toExist()
					const routing = yield* given({
						...LOADED,
						at: { tab: "routing" },
						grants: MEMBER,
						chains: { ok: populatedChains([ruleId(1)]) },
					})
					routing.expect(button("Add destination")).toBeDisabled()
					routing.expect(button("New chain")).toBeDisabled()
					routing.expect(locked("oncall:manage")).toExist()
					const maintenance = yield* given({
						...LOADED,
						at: { tab: "maintenance" },
						grants: MEMBER,
						windows: { ok: populatedWindows },
					})
					maintenance.expect(button("New window")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst follows incidents: no create action and no acknowledge", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...LOADED, grants: ANALYST, audience: "analyst" })
					s.expect(link("New rule")).toBeAbsent()
					s.expect(button("New rule")).toBeAbsent()
					s.expect(button(/^Acknowledge /)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("self-hosted has no session to read and holds every permission", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...LOADED, grants: undefined, isSelfHosted: true })
					s.expect(link("New rule")).toHaveAttribute("href", "/alerts/create")
					s.expect(button(/^Acknowledge /)).toExist()
					s.expect(locked("alerts:manage")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})

const MEMBER_GRANTS = { grants: MEMBER }
