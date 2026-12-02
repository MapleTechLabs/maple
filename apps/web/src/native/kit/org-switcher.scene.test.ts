// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { CREATE_VALUE, ORG_PREFIX } from "../../shell/clerk-org-switcher"
import { currentRegion } from "../../platform/region"
import { ORGS } from "./org-switcher-fixtures"
import { CreateOrganization, OrgSwitcherMessage, SwitchOrganization } from "./org-switcher-messages"
import { OrgSwitcherLayout, OrgSwitcherNoDeps, type OrgSwitcherProps } from "./OrgSwitcher"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS: OrgSwitcherProps = {
	id: "onboarding-org-switcher",
	memberships: ORGS,
	activeOrgId: ORGS[0].id,
	name: ORGS[0].name,
}

const picked = (value: string) => MenuEvents.SelectedItem({ value })
const nameField = HtmlLocator.placeholder("Organization name")
const createButton = HtmlLocator.role("button", { name: "Create" })
const form = Locator.inside(HtmlLocator.role("dialog"), Locator.tag("form"))

/** The create dialog opened from the menu and a name typed. */
const typed = (name: string) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(OrgSwitcherNoDeps, PROPS)
		s.childEmit(Menu, picked(CREATE_VALUE))
			.expect(Locator.text("Create organization"))
			.toExist()
			.expect(createButton)
			.toBeDisabled()
			.type(nameField, name)
			.expect(createButton)
			.toBeDisabled(false)
		return s
	})

describe("org switcher", () => {
	it("draws the active org's name and a Switch trigger", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(OrgSwitcherNoDeps, PROPS)
					s.expect(Locator.text("Acme Inc"))
						.toExist()
						.expect(HtmlLocator.role("button", { name: "Switch" }))
						.toHaveAttribute("aria-haspopup", "menu")
				}),
			),
		).resolves.toBeUndefined())

	it("picking another org switches to it here (a reload: same region)", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(OrgSwitcherNoDeps, PROPS)
					s.childEmit(Menu, picked(`${ORG_PREFIX}${ORGS[1].id}`)).expectExact(
						SwitchOrganization.make({ orgId: ORGS[1].id, targetUrl: null }),
					)
					s.resolve(SwitchOrganization, OrgSwitcherMessage.CompletedSwitchOrganization())
				}),
			),
		).resolves.toBeUndefined())

	it("picking the active org, or an org not in the list, does nothing", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(OrgSwitcherNoDeps, PROPS)
					s.childEmit(Menu, picked(`${ORG_PREFIX}${ORGS[0].id}`))
						.expectExact()
						.childEmit(Menu, picked(`${ORG_PREFIX}org_gone`))
						.expectExact()
				}),
			),
		).resolves.toBeUndefined())

	it("creating an org sends its name and region, then switches to it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* typed("Initech")
					s.submit(form)
						.expectExact(CreateOrganization.make({ name: "Initech", region: currentRegion }))
						.expect(createButton)
						.toHaveAttribute("data-loading", "")
						.expect(nameField)
						.toBeDisabled()
						.resolve(
							CreateOrganization,
							OrgSwitcherMessage.SucceededCreateOrganization({ orgId: "org_initech" }),
						)
						.expectExact(SwitchOrganization.make({ orgId: "org_initech", targetUrl: null }))
						.resolve(SwitchOrganization, OrgSwitcherMessage.CompletedSwitchOrganization())
				}),
			),
		).resolves.toBeUndefined())

	it("a refused create shows the API's message and keeps the form", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* typed("Initech")
					s.submit(form)
						.resolve(
							CreateOrganization,
							OrgSwitcherMessage.FailedCreateOrganization({ message: "Name taken" }),
						)
						.expect(Locator.text("Name taken"))
						.toExist()
						.expect(nameField)
						.toHaveValue("Initech")
						.expect(createButton)
						.toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("closing the dialog empties the form; a close while creating is ignored", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* typed("Initech")
					s.childEmit(Dialog, "onboarding-org-switcher-create", DialogEvents.RequestedClose())
						.expect(Locator.text("Create organization"))
						.toBeAbsent()
						.childEmit(Menu, picked(CREATE_VALUE))
						.expect(nameField)
						.toHaveValue("")
						.type(nameField, "Initech")
						.submit(form)
						.keepPending(CreateOrganization)
						.childEmit(Dialog, "onboarding-org-switcher-create", DialogEvents.RequestedClose())
						.expect(nameField)
						.toHaveValue("Initech")
						.resolve(
							CreateOrganization,
							OrgSwitcherMessage.FailedCreateOrganization({ message: "Down" }),
						)
				}),
			),
		).resolves.toBeUndefined())

	it("in the wrong-region layout it offers Open in the org's region beside Switch organization", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(OrgSwitcherNoDeps, {
						...PROPS,
						layout: OrgSwitcherLayout.RegionActions({
							openHref: "https://app.eu.maple.dev/traces",
							openLabel: "Open in EU",
						}),
					})
					s.expect(HtmlLocator.role("link", { name: "Open in EU" }))
						.toHaveAttribute("href", "https://app.eu.maple.dev/traces")
						.expect(HtmlLocator.role("button", { name: "Switch organization" }))
						.toHaveAttribute("aria-haspopup", "menu")
						.expect(HtmlLocator.role("button", { name: "Switch" }))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
