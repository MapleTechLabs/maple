import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { Option } from "effect"
import { Submodel } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as OrgSwitcherView from "../../shell/clerk-org-switcher-view"
import { accountLayout } from "../../layout/account-layout"
import { currentRegion, MAPLE_REGION_LABELS, regionAppUrl } from "../../platform/region"
import { button, linkButton } from "@maple/views/ui/button"
import { authDescription, authLayout, authTitle } from "./auth-layout"
import type * as ClerkScreens from "./clerk-screens"
import { clerkCard } from "./clerk-card"
import * as ClerkSignInView from "./clerk-sign-in-view"
import * as AccountMenu from "./account-menu"
import { accessOf, customerOf, type CustomerSlot, hasPlanOf, needsRegion } from "./plan-gate"
import type * as PricingCards from "./pricing-cards"
import { hasLapsedPlan } from "../kit/billing/plan-gating"
import * as SelectPlan from "./select-plan"
import type * as QuickStart from "./quick-start"
import { Message as QuickStartMessage } from "./quick-start"
import * as QuickStartTeamView from "./quick-start-team-view"
import * as PricingCardsView from "./pricing-cards-view"
import * as QuickStartView from "./quick-start-view"
import { bootSplash } from "../../layout/boot-splash"
import * as MenuView from "@maple/views/ui/menu-view"
import type * as CliLogin from "./cli-login"
import * as CreateOrgView from "./create-org-view"
import * as CliLoginView from "./cli-login-view"
import {
	type Message,
	type Model,
	type Screen,
	toClerkSignIn,
	toCliLogin,
	toCreateOrg,
	toMcpAuthorize,
	toQuickStart,
	toSelectPlan,
	toSwitcher,
	toUnsubscribe,
	toUserMenu,
} from "./index"
import type { Inputs } from "./inputs"
import type * as CreateOrg from "./create-org"
import type * as McpAuthorize from "./mcp-authorize"
import * as McpAuthorizeView from "./mcp-authorize-view"
import * as Unsubscribe from "./unsubscribe"
import { selfHostedWorkspace, workspaceCard } from "./workspace"
import { hstack } from "@maple/views/ui/stack"

/** A screen's view inputs: the session, plus markup the container owns (the org switcher). */
type ScreenInputs = Inputs & Readonly<{ workspace: () => Html }>

const cliLoginView = Submodel.defineView<CliLogin.Model, CliLogin.Message, ScreenInputs>((model, inputs, h) =>
	CliLoginView.view(h, model, inputs.workspace()),
)

const mcpAuthorizeView = Submodel.defineView<McpAuthorize.Model, McpAuthorize.Message, ScreenInputs>(
	(model, inputs, h) => McpAuthorizeView.view(h, model, inputs.workspace()),
)

const unsubscribeView = Submodel.defineView<Unsubscribe.Model, Unsubscribe.Message>((model, h) =>
	Unsubscribe.view(h, model),
)

type SwitcherToView = OrgSwitcherView.ViewInputs["toView"]

/** The Clerk org switcher menu around the screen's own trigger. */
const switcher = (
	h: HtmlBuilder<Message>,
	model: Model,
	inputs: Inputs,
	align: "start" | "end",
	toView: SwitcherToView,
): Html =>
	h.submodel({
		slotId: "onboarding-org-switcher",
		model: model.switcher,
		view: OrgSwitcherView.view,
		viewInputs: { memberships: inputs.memberships, activeOrgId: inputs.maybeOrgId, align, toView },
		toParentMessage: toSwitcher,
	})

/** The active org's name and the "Switch" menu, aligned to the card's end. */
const clerkWorkspace = (h: HtmlBuilder<Message>, model: Model, inputs: Inputs): Html =>
	switcher(h, model, inputs, "end", ({ trigger, withTrigger }) =>
		workspaceCard(
			h,
			Option.match(inputs.maybeOrganization, {
				onNone: () => "Current workspace",
				onSome: (org) => org.name,
			}),
			withTrigger(button(h, { variant: "outline", size: "sm", attributes: trigger }, ["Switch"])),
		),
	)

/** The header's account actions: the org switcher (Clerk mode only) and the user menu. */
export const accountCluster = (
	h: HtmlBuilder<Message>,
	model: Model,
	inputs: Inputs,
	label: Html,
	isClerk: boolean = isClerkAuthEnabled,
): Html => {
	const orgName = Option.match(inputs.maybeOrganization, {
		onNone: () => "Select organization",
		onSome: (org) => org.name,
	})
	// Nested so both menus' triggers and guards land as siblings in the one cluster `div`.
	const userMenu = (before: ReadonlyArray<Html>): Html =>
		h.submodel({
			slotId: "onboarding-user-menu",
			model: model.userMenu,
			view: MenuView.view,
			viewInputs: {
				entries: AccountMenu.userMenuEntries(h, inputs.maybeUser),
				className: isClerk ? "min-w-56" : "min-w-44",
				side: "bottom",
				align: "end",
				sideOffset: 4,
				toView: ({ trigger, withTrigger }) =>
					QuickStartView.accountClusterOf(h, [
						label,
						...before,
						...withTrigger(
							button(
								h,
								{
									variant: "outline",
									size: "sm",
									className: "pl-1 pr-2",
									attributes: [h.AriaLabel("Account menu"), ...trigger],
								},
								AccountMenu.userTriggerChildren(h, inputs.maybeUser),
							),
						),
					]),
			},
			toParentMessage: toUserMenu,
		})
	if (!isClerk) return userMenu([])
	// New users have exactly one org; a switcher there only drew repeated clicks.
	if (Option.isSome(inputs.maybeOrganization) && !AccountMenu.hasOrgChoice(inputs.memberships)) {
		return userMenu([AccountMenu.orgLabel(h, orgName)])
	}
	return switcher(h, model, inputs, "end", ({ trigger, withTrigger }) =>
		userMenu(
			withTrigger(
				button(
					h,
					{ variant: "outline", size: "sm", className: "pl-1.5", attributes: trigger },
					AccountMenu.orgTriggerChildren(h, orgName),
				),
			),
		),
	)
}

/** A new org is offered the no-card trial; one whose plan lapsed, a subscription. */
const offerOf = (customer: CustomerSlot): PricingCards.Offer =>
	hasLapsedPlan(customerOf(customer)) ? "Subscribe" : "Trial"

/** The splash until the progress and the plan are known, then the step. */
const quickStartView = Submodel.defineView<
	QuickStart.Model,
	QuickStart.Message,
	ScreenInputs & Readonly<{ accountCluster: (label: Html) => Html }>
>((model, inputs, h) =>
	model.state === null ||
	(!needsRegion(inputs.maybeOrganization) && accessOf(inputs.customer) === "loading")
		? bootSplash(h)
		: QuickStartView.view(h, model, {
				accountCluster: inputs.accountCluster,
				needsRegion: needsRegion(inputs.maybeOrganization),
				// A failed plan read fails open, as the gate does, rather than asking for a plan again.
				hasPlan: hasPlanOf(inputs.customer),
				timeZone: inputs.timeZone,
				orgName: Option.match(inputs.maybeOrganization, {
					onNone: () => "Your team",
					onSome: (org) => org.name,
				}),
				teamStep: (orgName) => QuickStartTeamView.teamStep(h, model.team, orgName),
				planStep: QuickStartTeamView.planStep(
					h,
					accessOf(inputs.customer) === "loading",
					offerOf(inputs.customer),
					h.submodel({
						slotId: "quick-start-pricing",
						model: model.pricing,
						view: PricingCardsView.view,
						viewInputs: {
							offer: offerOf(inputs.customer),
						},
						toParentMessage: (message) => QuickStartMessage.GotPricingMessage({ message }),
					}),
				),
			}),
)

/** The splash until the customer is known. */
const selectPlanView = Submodel.defineView<SelectPlan.Model, SelectPlan.Message, ScreenInputs>(
	(model, inputs, h) =>
		accessOf(inputs.customer) === "loading"
			? bootSplash(h)
			: SelectPlan.view(h, model, customerOf(inputs.customer)),
)

/** `/org-required`: create the first organization, or join one that invited the user. */
const createOrgView = Submodel.defineView<CreateOrg.Model, CreateOrg.Message, ScreenInputs>(
	(model, inputs, h) =>
		CreateOrgView.view(
			h,
			model,
			Option.getOrNull(Option.flatMapNullishOr(inputs.maybeUser, (user) => user.email)),
			inputs.memberships,
		),
)

/** This region has nothing to show for an org another region serves. */
const wrongRegionView = (
	h: HtmlBuilder<Message>,
	model: Model,
	inputs: Inputs,
	screen: ClerkScreens.WrongRegion,
): Html => {
	// The page is on its way to the org's region.
	if (screen.isLeaving) return bootSplash(h)
	const orgName = Option.match(inputs.maybeOrganization, {
		onNone: () => "This organization",
		onSome: (org) => org.name,
	})
	const target = MAPLE_REGION_LABELS[screen.region]
	const here = MAPLE_REGION_LABELS[currentRegion]
	const url = regionAppUrl(screen.region)
	return authLayout(h, "max-w-lg", [
		// One text node per part.
		authTitle(h, [orgName, " is in the ", target.short, " region"]),
		authDescription(h, [
			"Its data is stored in the ",
			target.name,
			". You are on the ",
			here.short,
			" dashboard, which keeps a separate set of organizations.",
		]),
		switcher(h, model, inputs, "start", ({ trigger, withTrigger }) =>
			hstack(h, { gap: "2", align: "center", wrap: true, className: "mt-6" }, [
				...(url === undefined
					? []
					: [linkButton(h, { href: `${url}${screen.href}` }, [`Open in ${target.short}`])]),
				...withTrigger(
					button(h, { variant: "outline", attributes: trigger }, ["Switch organization"]),
				),
			]),
		),
	])
}

const screenView = (h: HtmlBuilder<Message>, model: Model, inputs: Inputs): Html => {
	const screen: Screen = model.screen
	const slotId = `onboarding:${screen._tag}`
	const viewInputs: ScreenInputs = {
		...inputs,
		workspace: () =>
			isClerkAuthEnabled ? clerkWorkspace(h, model, inputs) : selfHostedWorkspace(h, inputs.maybeOrgId),
	}
	switch (screen._tag) {
		case "CliLogin":
			return h.submodel({
				slotId,
				model: screen,
				view: cliLoginView,
				viewInputs,
				toParentMessage: toCliLogin,
			})
		case "McpAuthorize":
			return h.submodel({
				slotId,
				model: screen,
				view: mcpAuthorizeView,
				viewInputs,
				toParentMessage: toMcpAuthorize,
			})
		case "Unsubscribe":
			return h.submodel({
				slotId,
				model: screen,
				view: unsubscribeView,
				toParentMessage: toUnsubscribe,
			})
		case "ClerkSignIn":
			return ClerkSignInView.view(h, screen, toClerkSignIn)
		case "SignUp":
			return accountLayout(h, [clerkCard(h, "SignUp", screen.target)])
		case "SessionTask":
			return accountLayout(h, [
				clerkCard(
					h,
					screen.task === "reset-password" ? "TaskResetPassword" : "TaskSetupMFA",
					screen.target,
				),
			])
		case "OrgRequired":
			return h.submodel({
				slotId,
				model: screen,
				view: createOrgView,
				viewInputs,
				toParentMessage: toCreateOrg,
			})
		case "WrongRegion":
			return wrongRegionView(h, model, inputs, screen)
		case "SelectPlan":
			return h.submodel({
				slotId,
				model: screen,
				view: selectPlanView,
				viewInputs,
				toParentMessage: toSelectPlan,
			})
		case "QuickStart":
			return h.submodel({
				slotId,
				model: screen,
				view: quickStartView,
				viewInputs: {
					...viewInputs,
					accountCluster: (label) => accountCluster(h, model, inputs, label),
				},
				toParentMessage: toQuickStart,
			})
	}
}

export const view = Submodel.defineView<Model, Message, Inputs>((model, inputs, h) =>
	screenView(h, model, inputs),
)
