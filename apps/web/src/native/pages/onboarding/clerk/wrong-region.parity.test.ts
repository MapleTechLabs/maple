// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The wrong-region notice, held to what the Foldkit onboarding container draws for the same session
// (`__parity__/wrong-region-<state>.html`).
import { OrgId } from "@maple/domain"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import { Effect, Layer, Option } from "effect"
import { describe, expect, it } from "vitest"
import * as Onboarding from "../../../../page/onboarding"
import { initCustomer } from "../../../../page/onboarding/plan-gate"
import * as OnboardingView from "../../../../page/onboarding/view"
import type { ClerkOrganization } from "../../../../platform/clerk"
import { AppRoute } from "../../../../route"
import { orgOf } from "../../../kit/org-switcher-fixtures"
import { CreateOrganization, SwitchOrganization } from "../../../kit/org-switcher-messages"
import { LeaveForUrl } from "../workspace"
import { WrongRegionPageNoDeps, type WrongRegionProps } from "./WrongRegionPage"

const organization: ClerkOrganization = {
	...orgOf("org_eu", "Acme EU"),
	homeRegion: "eu",
	isServedHere: false,
}
const usOrganization: ClerkOrganization = { ...orgOf("org_us", "Acme US"), id: OrgId.make("org_us") }

const inputs: Onboarding.Inputs = {
	session: "SignedIn",
	maybeOrgId: Option.some(organization.id),
	maybeOrganization: Option.some(organization),
	memberships: [organization, usOrganization],
	maybeUser: Option.none(),
	customer: initCustomer(),
	timeZone: "UTC",
	maybePendingTask: Option.none(),
}

const foldkit = (isLeaving: boolean) => {
	const step = Option.getOrThrow(
		Onboarding.init(AppRoute.Traces({ search: {} }), "WrongRegion:/traces", inputs),
	)
	const model: Onboarding.Model =
		step.model.screen._tag === "WrongRegion"
			? { ...step.model, screen: { ...step.model.screen, isLeaving } }
			: step.model
	return foldkitHtml<Onboarding.Message>((h) =>
		h.submodel({
			slotId: "onboarding",
			model,
			view: OnboardingView.view,
			viewInputs: inputs,
			toParentMessage: (message) => message,
		}),
	)
}

const propsOf = (leaveTarget: string | null): WrongRegionProps => ({
	region: "eu",
	href: "/traces",
	leaveTarget,
	orgName: organization.name,
	memberships: inputs.memberships,
	activeOrgId: organization.id,
})

const noRequests = Layer.mergeAll(
	LeaveForUrl.toLayer(() => Effect.void),
	SwitchOrganization.toLayer(() => Effect.never),
	CreateOrganization.toLayer(() => Effect.never),
)

describe("wrong-region parity", () => {
	it("the Foldkit notice draws each state's baseline", async () => {
		await expect(await foldkit(false)).toMatchFileSnapshot("__parity__/wrong-region.html")
		await expect(await foldkit(true)).toMatchFileSnapshot("__parity__/wrong-region-leaving.html")
	})

	it("the Effect UI notice draws each state's baseline", async () => {
		await expect(
			await componentHtml(WrongRegionPageNoDeps, propsOf(null), noRequests),
		).toMatchFileSnapshot("__parity__/wrong-region.html")
		await expect(
			await componentHtml(
				WrongRegionPageNoDeps,
				propsOf("https://app.eu.maple.dev/traces"),
				noRequests,
			),
		).toMatchFileSnapshot("__parity__/wrong-region-leaving.html")
	})
})
