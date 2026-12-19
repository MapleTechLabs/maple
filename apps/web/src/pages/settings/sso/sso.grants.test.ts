import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { sessionOf, settingsFixtureProps } from "../page/fixtures"
import { SETTINGS_PAGE_ENTRY, SettingsPageNoDeps } from "../page/SettingsPage"
import * as fx from "./fixture-sso"
import { SsoTabProps } from "./model"
import { SsoTab } from "./SsoTab"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string) => HtmlLocator.role("button", { name })

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const CUSTOM: ReadonlyArray<Policy.Permission> = [...Policy.grantsOf(["org:analyst"]), "sso:manage"]
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })
const DENIAL = Policy.denialFor("sso:manage").message

const GRANTS = [
	["an admin", ADMIN],
	["a member", MEMBER],
	["a custom role with sso:manage", CUSTOM],
] as const

const scene = (
	grants: ReadonlyArray<Policy.Permission>,
	isKnownMember = true,
	document = fx.fullSsoDocument(),
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(SsoTab, { orgId: "org_parity", grants, isKnownMember })
		s.loaded("document", document)
		if (Policy.can(grants, "sso:manage")) s.loaded("members", fx.SSO_MEMBERS)
		return s
	})

describe("/settings SSO & SCIM grants", () => {
	it("hands each role’s grants and known role to the tab", async () => {
		for (const [_name, grants] of GRANTS) {
			await expect(
				run(
					Effect.gen(function* () {
						const page = yield* HtmlScene.make(
							SettingsPageNoDeps,
							settingsFixtureProps({ tab: "sso" }),
						)
						page.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
						const tab = Arr.findFirst(Scene.children(page.view, SsoTab), () => true)
						expect(
							Option.map(tab, (child) => Schema.decodeUnknownSync(SsoTabProps)(child.props)),
							String(_name),
						).toEqual(Option.some({ orgId: "org_parity", grants, isKnownMember: true }))
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("changes SSO only with `sso:manage`", async () => {
		for (const [_name, grants] of GRANTS) {
			const canManage = Policy.can(grants, "sso:manage")
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* scene(grants)
						if (canManage) {
							s.expect(button("Add domain")).toBeDisabled(false)
							s.expect(button("Edit")).toBeDisabled(false)
							s.expect(button("Rotate token")).toBeDisabled(false)
							s.expect(HtmlLocator.role("group", { name: DENIAL })).toBeAbsent()
							s.expect(Locator.text("Break-glass access")).toExist()
							s.expect(Locator.text("Role mapping")).toExist()
						} else {
							s.expect(Locator.text(DENIAL)).toExist()
							s.expect(button("Add domain")).toBeDisabled()
							s.expect(button("Edit")).toBeDisabled()
							s.expect(button("Rotate token")).toBeDisabled()
							s.expect(HtmlLocator.role("switch", { name: "Require SSO" })).toHaveAttribute(
								"aria-disabled",
								"true",
							)
							// The API sends a reader no break-glass list or groups: the sections are not drawn.
							s.expect(Locator.text("Break-glass access")).toBeAbsent()
							s.expect(Locator.text("Role mapping")).toBeAbsent()
						}
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("buys an add-on only with `sso:manage`", async () => {
		for (const [_name, grants] of GRANTS) {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* scene(
							grants,
							true,
							fx.ssoDocument({ ssoEntitled: false, scimEntitled: false }),
						)
						s.expect(button("Add single sign-on")).toBeDisabled(!Policy.can(grants, "sso:manage"))
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("an unconfirmed role never claims the viewer is not an admin, and still locks the controls", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* scene([], false, fx.connectedSsoDocument())
					s.expect(Locator.text(DENIAL)).toBeAbsent()
					s.expect(button("Edit")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})
})
