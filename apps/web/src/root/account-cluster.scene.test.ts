// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The onboarding header's account actions, ported from `page/onboarding/account-cluster.scene.test.ts`:
// one org reads as its name, several keep the switcher, and Log out reaches the shell.
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { OrgId } from "@maple/domain"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { ClerkOrganization } from "../platform/clerk"
import { AccountCluster } from "./AccountCluster"
import { RootMessage } from "./model"

const orgOf = (id: string, name: string): ClerkOrganization => ({
	id: OrgId.make(id),
	name,
	imageUrl: "",
	homeRegion: "us",
	isServedHere: true,
	isRegionOpen: false,
	flags: {
		aiAutoTriage: false,
		alertFlows: false,
		dataSources: false,
		deployments: false,
		llmEvals: false,
		securityAudit: false,
		securityPosture: false,
		smartAlertsShadow: false,
	},
})

const acme = orgOf("org_acme", "Acme")

const Host = Html.component({
	name: "AccountClusterHost",
	props: Schema.Struct({ isClerk: Schema.Boolean, orgs: Schema.Number }),
	model: Schema.Struct({ last: Schema.String }),
	message: RootMessage,
}).make({
	init: () => ({ last: "" }),
	update: ($, message) =>
		$.set({ last: message._tag === "GotShellMessage" ? message.message._tag : message._tag }),
	view: (h, model) =>
		h.div.attrs({ "data-last": model.last }).children(
			AccountCluster(h, {
				isClerk: h.props.isClerk,
				maybeOrganization: Option.some(acme),
				memberships: h.props.orgs > 1 ? [acme, orgOf("org_beta", "Beta")] : [acme],
				maybeUser: Option.none(),
			}),
		),
})

const expectCluster = (props: typeof Host.props.Type, steps: (s: HtmlScene.Steps<typeof Host>) => void) =>
	Effect.runPromise(
		Effect.scoped(
			Effect.gen(function* () {
				steps(yield* HtmlScene.make(Host, props))
			}),
		),
	)

const accountMenu = HtmlLocator.role("button", { name: "Account menu" })
/** Whether the org switcher (a child component the scene does not draw) is under `node`. */
const hasSwitcher = (node: Locator.Node): boolean =>
	node.props?.["id"] === "onboarding-org-switcher" || Arr.some(node.children ?? [], hasSwitcher)
const switcherShown = (s: HtmlScene.Steps<typeof Host>) => hasSwitcher(s.get(Locator.attr("data-last")))

describe("onboarding header account actions", () => {
	it("a member of one org sees its name, with no switcher to click", () =>
		expectCluster({ isClerk: true, orgs: 1 }, (s) => {
			s.expect(Locator.text("Acme")).toExist()
			s.expect(HtmlLocator.role("button", { name: /Acme/ })).toBeAbsent()
			s.expect(accountMenu).toExist()
			expect(switcherShown(s)).toBe(false)
		}))

	it("a member of several orgs keeps the switcher", () =>
		expectCluster({ isClerk: true, orgs: 2 }, (s) => {
			expect(switcherShown(s)).toBe(true)
			s.expect(Locator.text("Acme")).toBeAbsent()
		}))

	it("self-hosted has the user menu alone", () =>
		expectCluster({ isClerk: false, orgs: 1 }, (s) => {
			s.expect(Locator.text("Acme")).toBeAbsent()
			expect(switcherShown(s)).toBe(false)
			s.expect(accountMenu).toExist()
		}))

	it("Log out in the user menu goes to the shell's log out", () =>
		expectCluster({ isClerk: true, orgs: 1 }, (s) => {
			s.childEmit(Menu, "onboarding-user-menu", MenuEvents.SelectedItem({ value: "log-out" }))
			s.expect(Locator.attr("data-last", "ClickedLogOut")).toExist()
		}))
})
