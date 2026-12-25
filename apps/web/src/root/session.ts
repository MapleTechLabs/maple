/**
 * What the native root derives from its session (pure): the page context, the shell's Clerk inputs,
 * the onboarding inputs and screen key, the plan and region gates, and the redirects that run before
 * any page mounts. Ported from the Foldkit root's `update.ts` with the same rules.
 */
import { OrgId as OrgIdSchema, type OrgId } from "@maple/domain"
import { ENABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import * as Policy from "@maple/domain/policy"
import { validateInternalRedirect } from "@maple/ui/lib/sanitizers"
import { Option, Schema } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { fromString as urlFromString } from "@/route/url"
import { rendersShell } from "../shell/chrome"
import { getAiCardGate, getProfilesAccess } from "../kit/billing/plan-gating"
import type { Inputs as OnboardingInputs } from "../pages/onboarding/model/inputs"
import { customerOf, type Gate, planGate, wrongRegionOf } from "../pages/onboarding/model/plan-gate"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { authTargetOf, loadedAuthProducts } from "../platform/auth-products"
import { clerkSatellite, isClerkSatellite, satelliteHandoffUrl } from "../platform/clerk-satellite"
import {
	AppRoute,
	flaggedRouteRedirect,
	hrefOf,
	isPublicRoute,
	type Redirect,
	routeRedirect,
	scopedRoleRedirect,
	securityRouteRedirect,
	smartAlertsRouteRedirect,
	urlToAppRoute,
} from "../route"
import {
	canReadDeployments,
	canReadSmartAlerts,
	hasSmartAlerts,
	presenceOf,
	canManageBilling,
	type ShellClerk,
	shellAudience,
} from "./shell/state"
import type { NativePageContext } from "../context"
import type { RootModel } from "./model"
import { APP } from "@/app"

/**
 * A lab boots the root on one page with fixture data (`nativeShellLab`): signed in to its org, its
 * viewer as the shell's Clerk input, no gates or redirects. Set once, before the lab mounts; `current`
 * stays `null` in the app.
 */
interface LabMode {
	current: Readonly<{ clerk: ShellClerk | null }> | null
}

const labMode: LabMode = { current: null }

export const enterLabMode = (clerk: ShellClerk | null): void => {
	labMode.current = { clerk }
}

export const isLabMode = (): boolean => labMode.current !== null

/** Public routes a page renders bare, outside the shell (`/share/$token`). */
export const isBarePageRoute = AppRoute.isAnyOf(["Share"])

/** The org a bare public page (a share link) is keyed under when nobody is signed in. */
const PUBLIC_ORG = Schema.decodeOption(OrgIdSchema)("public")

/** The org Clerk has active, as `useOrganization()` reads it. */
export const clerkOrganizationOf = (model: RootModel) =>
	Option.flatMap(Option.fromNullishOr(model.clerkSnapshot), (snapshot) => snapshot.maybeOrganization)

const pendingTaskOf = (model: RootModel) =>
	Option.flatMap(Option.fromNullishOr(model.clerkSnapshot), (snapshot) => snapshot.maybePendingTask)

/** The signed-in org, if any. */
export const sessionOrgOf = (model: RootModel): Option.Option<OrgId> =>
	model.session._tag === "SignedIn" ? model.session.maybeOrgId : Option.none()

/** The session as the onboarding screens read it. */
export const onboardingInputsOf = (model: RootModel): Option.Option<OnboardingInputs> => {
	if (model.session._tag === "Resolving") return Option.none()
	const snapshot = Option.fromNullishOr(model.clerkSnapshot)
	return Option.some({
		session: model.session._tag,
		maybeOrgId: sessionOrgOf(model),
		maybeOrganization: Option.flatMap(snapshot, (clerk) => clerk.maybeOrganization),
		memberships: Option.match(snapshot, { onNone: () => [], onSome: (clerk) => clerk.memberships }),
		maybeUser: Option.flatMap(snapshot, (clerk) => clerk.maybeUser),
		customer: model.customer,
		timeZone: model.timeZone,
		maybePendingTask: Option.flatMap(snapshot, (clerk) => clerk.maybePendingTask),
		hasMigrations: flagOf(model, "migrations"),
	})
}

/** The Clerk user, orgs and customer the shell reads; `null` self-hosted. */
export const shellClerkOf = (model: RootModel): ShellClerk | null =>
	labMode.current !== null
		? labMode.current.clerk
		: isClerkAuthEnabled
			? Option.match(onboardingInputsOf(model), {
					onNone: () => null,
					onSome: (inputs) => {
						const live = customerOf(model.customer)
						const billing =
							live === undefined
								? Option.getOrUndefined(
										Option.flatMapNullishOr(
											inputs.maybeOrgId,
											(orgId) => model.shell.rememberedBilling[orgId],
										),
									)
								: { customer: live, readAtMs: model.customer.readAtMs ?? 0 }
						return {
							maybeUserId: Option.flatMap(
								Option.fromNullishOr(model.clerkSnapshot),
								(s) => s.maybeUserId,
							),
							maybeUser: inputs.maybeUser,
							maybeOrganization: inputs.maybeOrganization,
							memberships: inputs.memberships,
							customer: billing?.customer,
							customerReadAtMs: billing?.readAtMs ?? 0,
							maybeGrants: Option.flatMap(
								Option.fromNullishOr(model.clerkSnapshot),
								(s) => s.maybeGrants,
							),
						}
					},
				})
			: null

/** The Clerk auth pages: `clerkReverseRedirect` settles those before any plan gate. */
const isClerkAuthPage = AppRoute.isAnyOf(["SignIn", "SignUp", "OrgRequired"])

/** `ClerkReverseRedirects`' plan and region gates, for a signed-in Clerk org off the auth pages. */
export const planGateOf = (model: RootModel): Option.Option<Gate> =>
	Option.filter(
		sessionOrgOf(model),
		() => isClerkAuthEnabled && !isLabMode() && !isClerkAuthPage(model.route),
	).pipe(
		Option.map((orgId) =>
			planGate({
				route: model.route,
				organization: clerkOrganizationOf(model),
				customer: model.customer,
				isKnownToRenderApp: model.knownToRenderApp[orgId] ?? false,
			}),
		),
	)

export const isWrongRegion = (model: RootModel): boolean =>
	Option.exists(planGateOf(model), (gate) => gate.wrongRegion !== null)

export const flagOf = (
	model: RootModel,
	flag: "securityPosture" | "securityAudit" | "llmEvals" | "alertFlows" | "deployments" | "migrations",
) =>
	!isClerkAuthEnabled ||
	isLabMode() ||
	Option.exists(clerkOrganizationOf(model), (organization) => organization.flags[flag])

/** The viewport flags every page gets, as the shell reads them. */
export const mediaOf = (model: RootModel) => ({
	isMobile: model.shell.isMobile,
	isBelowSm: model.shell.isBelowSm,
	isBelowLg: model.shell.isFilterCollapsed,
})

const overviewViewer = (clerk: ShellClerk | null) => {
	const userId = isClerkAuthEnabled ? Option.getOrNull(clerk?.maybeUserId ?? Option.none()) : "self-hosted"
	if (!userId) return {}
	const can = (permission: Policy.Permission) =>
		!isClerkAuthEnabled ||
		Option.exists(clerk?.maybeGrants ?? Option.none(), (grants) => Policy.can(grants, permission))
	return {
		overviewViewer: {
			userId,
			deployments: canReadDeployments(clerk),
			telemetry: can("telemetry:read"),
			budgets: can("slos:manage"),
			reviews: can("code_review:configure"),
		},
	}
}

/** Read from the live customer only, so everything the plan gates on a page agrees. */
const aiCardGateIn = (model: RootModel) =>
	isClerkAuthEnabled && !isLabMode() ? (getAiCardGate(customerOf(model.customer)) ?? null) : null

/** What every page reads from the root: a signed-in org on a shell route, or a bare public page. */
const signedInPageContext = (model: RootModel, orgId: OrgId): NativePageContext => ({
	orgId,
	...overviewViewer(shellClerkOf(model)),
	pinnedNamespace: model.shell.pinnedNamespaces[orgId] ?? null,
	timeZone: model.timeZone,
	infra: {
		presence: presenceOf(model.shell),
		isPresenceFailed: AsyncData.isFailure(model.shell.infraPresence),
		isConfirmed: model.shell.isInfraConfirmed,
		integrations: model.shell.integrations,
		remembered: model.shell.rememberedSurfaces[orgId] ?? null,
	},
	audience: shellAudience(shellClerkOf(model)),
	hasLlmEvals: flagOf(model, "llmEvals"),
	hasSecurityPosture: flagOf(model, "securityPosture"),
	hasSecurityAudit: flagOf(model, "securityAudit"),
	hasAlertFlows: flagOf(model, "alertFlows"),
	hasSmartAlerts: hasSmartAlerts(shellClerkOf(model), aiCardGateIn(model)),
	canReadSmartAlerts: canReadSmartAlerts(shellClerkOf(model)),
	canManageBilling: canManageBilling(shellClerkOf(model)),
	canReadDeployments:
		!isLabMode() &&
		flagOf(model, "deployments") &&
		(!isClerkAuthEnabled ||
			Option.exists(
				Option.flatMap(Option.fromNullishOr(model.clerkSnapshot), (s) => s.maybeGrants),
				(grants) => Policy.can(grants, "deployments:read") && !Policy.isScoped(grants),
			)),
	aiCardGate: aiCardGateIn(model),
	profilesAccess:
		isClerkAuthEnabled && !isLabMode() ? getProfilesAccess(customerOf(model.customer)) : "unknown",
	requiresSession: isClerkAuthEnabled,
	platform: model.shell.platform,
})

export const pageContextOf = (model: RootModel): Option.Option<NativePageContext> => {
	const base = (orgId: OrgId) => ({
		orgId,
		pinnedNamespace: null,
		timeZone: model.timeZone,
		infra: null,
		audience: "operator" as const,
		hasLlmEvals: false,
		hasSecurityPosture: false,
		hasSecurityAudit: false,
		hasAlertFlows: false,
		hasSmartAlerts: false,
		aiCardGate: null,
		profilesAccess: "unknown" as const,
		requiresSession: isClerkAuthEnabled,
		platform: model.shell.platform,
	})
	if (model.session._tag === "Resolving") return Option.none()
	if (isBarePageRoute(model.route))
		return Option.map(
			Option.orElse(sessionOrgOf(model), () => PUBLIC_ORG),
			base,
		)
	if (model.session._tag === "SignedOut") return Option.none()
	// The wrong-region screen replaces the page, so it reads nothing this region would refuse.
	return Option.filter(sessionOrgOf(model), () => rendersShell(model.route) && !isWrongRegion(model)).pipe(
		Option.map((orgId) => signedInPageContext(model, orgId)),
	)
}

/**
 * The context QuickStart's provider connect drawer mounts with: `/quick-start` is a bare route
 * (`rendersShell` is false), so `pageContextOf` intentionally omits it, while the drawer still
 * needs the active org context once signed in and in the right region.
 */
export const connectContextOf = (model: RootModel): Option.Option<NativePageContext> => {
	if (model.session._tag !== "SignedIn" || isWrongRegion(model)) return Option.none()
	return Option.map(sessionOrgOf(model), (orgId) => signedInPageContext(model, orgId))
}

/** Where a finished sign-up lands: its `redirect_url` (a path or a product's app), else onboarding. */
const signUpTargetOf = (raw: string | undefined): string => {
	const target = authTargetOf(loadedAuthProducts(), raw)
	return target === null || target === "/" ? "/quick-start" : target
}

/** Clerk's reverse redirects: signed in, leave the auth pages. */
const clerkReverseRedirect = (route: AppRoute, maybeOrgId: Option.Option<unknown>): Option.Option<Redirect> =>
	AppRoute.matchOrElse<Option.Option<Redirect>>(
		route,
		{
			SignIn: ({ search }) =>
				Option.some({
					url: authTargetOf(loadedAuthProducts(), search.redirect_url) ?? "/",
					isReplace: true,
				}),
			// A product's app onboards its own sign-ups: the API tags a new org by the request's origin.
			SignUp: ({ search }) =>
				Option.some({ url: signUpTargetOf(search.redirect_url), isReplace: true }),
			OrgRequired: ({ search }) =>
				Option.isSome(maybeOrgId)
					? Option.some({
							url: validateInternalRedirect(search.redirect_url) ?? "/",
							isReplace: true,
						})
					: Option.none(),
		},
		() => Option.none(),
	)

const toHome: Redirect = { url: "/", isReplace: true }

/** A pending session's task screen is `/sign-in`, returning to where the user was headed. */
const pendingTaskRedirect = (route: AppRoute): Option.Option<Redirect> => {
	if (route._tag === "SignIn" || (isPublicRoute(route) && !isClerkAuthPage(route))) return Option.none()
	const target = AppRoute.matchOrElse(
		route,
		{
			SignUp: ({ search }) => signUpTargetOf(search.redirect_url),
			OrgRequired: ({ search }) => validateInternalRedirect(search.redirect_url),
		},
		() => hrefOf(route),
	)
	return Option.some({
		url: hrefOf(AppRoute.SignIn({ search: { redirect_url: target ?? "/" } })),
		isReplace: true,
	})
}

/** A satellite never signs in itself: its `/sign-in` and `/sign-up` go to the primary's, and back. */
const satelliteHandoffOf = (route: AppRoute): Option.Option<Redirect> =>
	Option.flatMap(clerkSatellite, (satellite) =>
		route._tag === "SignIn" || route._tag === "SignUp"
			? Option.some({
					url: satelliteHandoffUrl(
						satellite,
						route._tag,
						new URL(
							validateInternalRedirect(route.search.redirect_url) ?? "/",
							window.location.origin,
						).href,
					),
					isReplace: true,
				})
			: Option.none(),
	)

/** The root `beforeLoad` gate: sign-in when signed out, `/org-required` without an org. */
const sessionRedirect = (model: RootModel): Option.Option<Redirect> => {
	const { route, session } = model
	if (session._tag === "Resolving") return Option.none()
	if (session._tag === "SignedOut")
		return isPublicRoute(route)
			? satelliteHandoffOf(route)
			: Option.some({
					url: hrefOf(AppRoute.SignIn({ search: { redirect_url: hrefOf(route) } })),
					isReplace: true,
				})
	if (isClerkAuthEnabled && Option.isSome(pendingTaskOf(model))) return pendingTaskRedirect(route)
	if (isPublicRoute(route))
		return isClerkAuthEnabled
			? clerkReverseRedirect(route, session.maybeOrgId)
			: route._tag === "SignUp" || route._tag === "OrgRequired"
				? Option.some(toHome)
				: Option.none()
	if (!isClerkAuthEnabled && route._tag === "SelectPlan") return Option.some(toHome)
	return Option.isNone(session.maybeOrgId)
		? Option.some({
				url: hrefOf(AppRoute.OrgRequired({ search: { redirect_url: hrefOf(route) } })),
				isReplace: true,
			})
		: Option.none()
}

/** Where the active Clerk org's rollouts send a route; self-hosted has every rollout. */
const flagRedirectOf = (model: RootModel): Option.Option<Redirect> =>
	isClerkAuthEnabled
		? Option.flatMap(clerkOrganizationOf(model), (organization) =>
				flaggedRouteRedirect(model.route, organization.flags),
			)
		: flaggedRouteRedirect(model.route, ENABLED_ORGANIZATION_FEATURE_FLAGS)

/** A page the viewer's role cannot read; waits for Clerk's membership read. */
const roleRedirectOf = (model: RootModel): Option.Option<Redirect> =>
	isClerkAuthEnabled
		? Option.flatMap(
				Option.flatMap(Option.fromNullishOr(model.clerkSnapshot), (snapshot) => snapshot.maybeGrants),
				(grants) =>
					scopedRoleRedirect(model.route, Policy.isScoped(grants)).pipe(
						Option.orElse(() =>
							securityRouteRedirect(model.route, Policy.can(grants, "security:manage")),
						),
						Option.orElse(() =>
							smartAlertsRouteRedirect(model.route, Policy.can(grants, "telemetry:read")),
						),
					),
			)
		: Option.none()

/** A redirect's target as a route; the URLs the app builds are same-origin paths. */
const routeOfUrl = (url: string): Option.Option<AppRoute> =>
	Option.map(urlFromString(new URL(url, "https://dashboard.invalid").href), urlToAppRoute)

/**
 * Where this app sends a signed-in shell route it does not serve; never the sign-in, onboarding or
 * plan pages, and never to a page the viewer's role or rollouts would send straight back (a loop).
 */
const appRedirectOf = (model: RootModel): Option.Option<Redirect> =>
	model.session._tag === "SignedIn" && rendersShell(model.route)
		? Option.filter(APP.redirect(model.route), ({ url }) =>
				Option.match(routeOfUrl(url), {
					onNone: () => true,
					onSome: (route) =>
						Option.isNone(roleRedirectOf({ ...model, route })) &&
						Option.isNone(flagRedirectOf({ ...model, route })),
				}),
			)
		: Option.none()

/** The redirect due for the route and session, if any (the Foldkit root's `followRedirects`). */
export const redirectOf = (model: RootModel): Option.Option<Redirect> => {
	if (model.session._tag === "Resolving" || isLabMode()) return Option.none()
	const base = Option.orElse(routeRedirect(model.route), () => sessionRedirect(model))
	return model.session._tag === "SignedOut"
		? base
		: base.pipe(
				Option.orElse(() => appRedirectOf(model)),
				Option.orElse(() => Option.flatMap(planGateOf(model), (gate) => gate.redirect)),
				Option.orElse(() => flagRedirectOf(model)),
				Option.orElse(() => roleRedirectOf(model)),
			)
}

/** A flag-, role-, plan- or app-gated route is on its way elsewhere: no page mounts. */
export const isRouteHeldBack = (model: RootModel): boolean =>
	!isLabMode() &&
	(Option.exists(planGateOf(model), (gate) => gate.isSplash || Option.isSome(gate.redirect)) ||
		Option.isSome(appRedirectOf(model)) ||
		Option.isSome(flagRedirectOf(model)) ||
		Option.isSome(roleRedirectOf(model)))

/**
 * The route waits only on the plan check's splash (a first visit, until the customer read returns):
 * no flag or role redirect is due, so the page that mounts after it is this route's.
 */
export const isHeldBySplash = (model: RootModel): boolean =>
	!isLabMode() &&
	Option.exists(planGateOf(model), (gate) => gate.isSplash && Option.isNone(gate.redirect)) &&
	Option.isNone(appRedirectOf(model)) &&
	Option.isNone(flagRedirectOf(model)) &&
	Option.isNone(roleRedirectOf(model))

/** Where sign-in lands: a same-origin `redirect_url`, else `/`. */
export const targetAfterSignIn = (route: AppRoute): string =>
	AppRoute.matchOrElse(
		route,
		{ SignIn: ({ search }) => validateInternalRedirect(search.redirect_url) ?? "/" },
		() => "/",
	)

/** The onboarding screen's key for a route it renders in this session (`page/onboarding` `keyOf`). */
export const onboardingKeyOf = (route: AppRoute, inputs: OnboardingInputs): Option.Option<string> => {
	const isSignedOut = inputs.session === "SignedOut"
	const withOrg = (key: string) =>
		!isSignedOut && Option.isSome(inputs.maybeOrgId) ? Option.some(key) : Option.none()
	const isWrong =
		isClerkAuthEnabled &&
		Option.isSome(wrongRegionOf(inputs.maybeOrganization)) &&
		Option.isSome(withOrg(""))
	if (isWrong && !AppRoute.isAnyOf(["Unsubscribe", "SignIn", "SignUp", "OrgRequired"])(route))
		return Option.some(`WrongRegion:${hrefOf(route)}`)
	return AppRoute.matchOrElse<Option.Option<string>>(
		route,
		{
			CliLogin: () => withOrg("CliLogin"),
			McpAuthorize: () => withOrg("McpAuthorize"),
			QuickStart: () => withOrg("QuickStart"),
			SelectPlan: () => (isClerkAuthEnabled ? withOrg("SelectPlan") : Option.none()),
			Unsubscribe: ({ search }) => Option.some(`Unsubscribe:${search.token ?? ""}`),
			SignIn: () =>
				!isClerkAuthEnabled || (isSignedOut && isClerkSatellite)
					? Option.none()
					: isSignedOut
						? Option.some("ClerkSignIn")
						: Option.map(inputs.maybePendingTask, (task) => `SessionTask:${task}`),
			SignUp: () =>
				isClerkAuthEnabled && isSignedOut && !isClerkSatellite
					? Option.some("SignUp")
					: Option.none(),
			OrgRequired: () =>
				isClerkAuthEnabled && !isSignedOut && Option.isNone(inputs.maybeOrgId)
					? Option.some("OrgRequired")
					: Option.none(),
		},
		() => Option.none(),
	)
}

/** The open onboarding screen's key, if this route and session show one. */
export const openOnboardingKeyOf = (model: RootModel): Option.Option<string> =>
	Option.flatMap(onboardingInputsOf(model), (inputs) => onboardingKeyOf(model.route, inputs))
