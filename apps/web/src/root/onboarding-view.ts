/**
 * The onboarding and auth screens as the native root mounts them, one per screen key
 * (`docs/effect-ui-migration.md`, "Onboarding screens"): each gets the props the table there names,
 * and its app requests (toasts, navigation, a customer refresh) reach the root through the same
 * channels a page's do, under the screen's key.
 */
import { Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { productOfRedirect } from "@maple/domain/product"
import { Option, String as Str } from "effect"
import { getNoCardTrial, hasLapsedPlan, hasSelectedPlan } from "../kit/billing/plan-gating"
import type { Inputs } from "../pages/onboarding/model/inputs"
import {
	customerOf,
	hasPlanOf,
	leaveTargetOf,
	needsRegion,
	wrongRegionOf,
} from "../pages/onboarding/model/plan-gate"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { authTargetOf, loadedAuthProducts } from "../platform/auth-products"
import type { AccountBrand } from "../kit/AccountLayout"
import { AppRoute, hrefOf } from "../route"
import { appRequestsLayer } from "../app-requests"
import { ClerkCardPage } from "../pages/onboarding/clerk/ClerkCard"
import { ClerkSignInPage } from "../pages/onboarding/clerk/ClerkSignInPage"
import { WrongRegionPage } from "../pages/onboarding/clerk/WrongRegionPage"
import { CliLoginPage } from "../pages/onboarding/cli-login/CliLoginPage"
import { CreateOrgPage } from "../pages/onboarding/create-org/CreateOrgPage"
import { McpAuthorizePage } from "../pages/onboarding/mcp-authorize/McpAuthorizePage"
import { offerOf } from "../pages/onboarding/pricing/messages"
import { SelectPlanPage } from "../pages/onboarding/select-plan/SelectPlanPage"
import { UnsubscribePage, tokenOf } from "../pages/onboarding/unsubscribe/UnsubscribePage"
import { Workspace } from "../pages/onboarding/workspace"
import { RootMessage } from "./model"
import { pageChannelsLayer } from "./pages"
import type { NativePageContext } from "../context"
import { quickStartView } from "./quick-start-view"

type H = Html.H<RootMessage>

/** The channels every onboarding screen reports through: the root reads them as `onboarding`. */
export const ONBOARDING_KEY = "onboarding"

const withRequests = <C extends Component.Any>(component: C) =>
	Component.provide(component, [...appRequestsLayer]).pipe((provided) =>
		Component.provide(provided, () => pageChannelsLayer(ONBOARDING_KEY)),
	)

const ClerkSignInScreen = withRequests(ClerkSignInPage)
const WrongRegionScreen = withRequests(WrongRegionPage)
const CreateOrgScreen = withRequests(CreateOrgPage)
const SelectPlanScreen = withRequests(SelectPlanPage)
const UnsubscribeScreen = withRequests(UnsubscribePage)
const McpAuthorizeScreen = withRequests(McpAuthorizePage)
const CliLoginScreen = withRequests(CliLoginPage)

const workspaceOf = (inputs: Inputs) =>
	isClerkAuthEnabled
		? Workspace.Clerk({
				memberships: inputs.memberships,
				activeOrgId: Option.getOrNull(
					Option.map(inputs.maybeOrganization, (organization) => organization.id),
				),
				name: Option.match(inputs.maybeOrganization, {
					onNone: () => "Current workspace",
					onSome: (organization) => organization.name,
				}),
			})
		: Workspace.SelfHosted({ orgId: Option.getOrElse(inputs.maybeOrgId, () => "") })

/** Sign-in and sign-up also return to a configured product's app, under its name. */
const authRedirectOf = (search: Readonly<{ redirect_url?: string | undefined }>) =>
	authTargetOf(loadedAuthProducts(), search.redirect_url)

const brandOf = (search: Readonly<{ redirect_url?: string | undefined }>): AccountBrand =>
	Option.getOrNull(
		Option.map(productOfRedirect(loadedAuthProducts(), search.redirect_url), (product) => ({
			name: product.name,
			appUrl: product.appUrl,
			markUrl: product.markUrl ?? null,
		})),
	)

/** The screen for `key` on `route`, or `null` when the key names none. */
export const OnboardingScreen = (
	h: H,
	route: AppRoute,
	key: string,
	inputs: Inputs,
	connectContext: NativePageContext | null,
) => {
	if (Str.startsWith("WrongRegion:")(key))
		return Option.match(wrongRegionOf(inputs.maybeOrganization), {
			onNone: () => null,
			onSome: (region) =>
				WrongRegionScreen(h, {
					key,
					props: {
						region,
						href: hrefOf(route),
						leaveTarget: leaveTargetOf(region, hrefOf(route), inputs.memberships),
						orgName: Option.getOrNull(
							Option.map(inputs.maybeOrganization, (organization) => organization.name),
						),
						memberships: inputs.memberships,
						activeOrgId: Option.getOrNull(
							Option.map(inputs.maybeOrganization, (organization) => organization.id),
						),
					},
				}),
		})
	const customer = customerOf(inputs.customer)
	return AppRoute.matchOrElse(
		route,
		{
			Unsubscribe: ({ search }) =>
				UnsubscribeScreen(h, { key, props: { token: tokenOf(search.token) } }),
			McpAuthorize: ({ search }) =>
				McpAuthorizeScreen(h, {
					key,
					props: {
						requestId: search.request_id,
						workspace: workspaceOf(inputs),
					},
				}),
			CliLogin: ({ search }) =>
				CliLoginScreen(h, {
					key,
					props: {
						userCode: search.user_code,
						region: search.region,
						workspace: workspaceOf(inputs),
					},
				}),
			SignIn: ({ search }) =>
				Option.match(inputs.maybePendingTask, {
					onNone: () =>
						ClerkSignInScreen(h, {
							key,
							props: { target: authRedirectOf(search), brand: brandOf(search) },
						}),
					onSome: (task) =>
						ClerkCardPage(h, {
							key,
							props: {
								component: task === "reset-password" ? "TaskResetPassword" : "TaskSetupMFA",
								target: authRedirectOf(search) ?? "/",
								brand: brandOf(search),
							},
						}),
				}),
			// Without a redirect Clerk would send a fresh sign-up to "/"; new users belong in onboarding.
			SignUp: ({ search }) =>
				ClerkCardPage(h, {
					key,
					props: {
						component: "SignUp",
						target: authRedirectOf(search) ?? "/quick-start",
						brand: brandOf(search),
					},
				}),
			OrgRequired: () =>
				CreateOrgScreen(h, {
					key,
					props: {
						email: Option.getOrNull(
							Option.flatMapNullishOr(inputs.maybeUser, (user) => user.email),
						),
						fullName: Option.getOrNull(
							Option.flatMapNullishOr(inputs.maybeUser, (user) => user.fullName),
						),
						memberships: inputs.memberships,
					},
				}),
			SelectPlan: ({ search }) =>
				SelectPlanScreen(h, {
					key,
					props: {
						orgId: Option.getOrElse(inputs.maybeOrgId, () => ""),
						isReactivating: hasLapsedPlan(customer),
						isCheckoutReturn: search.checkout === "complete",
						isPlanActive: hasSelectedPlan(customer),
						redirectUrl: search.redirect_url,
					},
				}),
			QuickStart: ({ search }) =>
				quickStartView(
					h,
					key,
					{
						orgId: Option.getOrElse(inputs.maybeOrgId, () => ""),
						needsRegion: isClerkAuthEnabled && needsRegion(inputs.maybeOrganization),
						hasPlan: !isClerkAuthEnabled
							? true
							: inputs.customer.data._tag === "Success" ||
								  inputs.customer.data._tag === "Failure"
								? hasPlanOf(inputs.customer)
								: null,
						isPlanActive: !isClerkAuthEnabled || hasSelectedPlan(customer),
						offer: offerOf(hasLapsedPlan(customer)),
						trialEndsAt: isClerkAuthEnabled
							? (getNoCardTrial(customer, inputs.customer.readAtMs ?? 0)?.endsAt ?? null)
							: null,
						canManageBilling: connectContext?.canManageBilling === true,
						isCheckoutReturn: search.checkout === "complete",
						orgName: Option.match(inputs.maybeOrganization, {
							onNone: () => "Your team",
							onSome: (organization) => organization.name,
						}),
						timeZone: inputs.timeZone,
						redirectUrl: search.redirect_url,
						canEmailSetup: isClerkAuthEnabled,
						connectContext,
					},
					{
						isClerk: isClerkAuthEnabled,
						maybeOrganization: inputs.maybeOrganization,
						memberships: inputs.memberships,
						maybeUser: inputs.maybeUser,
					},
				),
		},
		() => null,
	)
}
