// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native root's view, as the Foldkit root's `view.ts`: the toast regions and the delegated
 * tooltip first, then the boot splash, an onboarding or auth screen, the self-hosted sign-in, or the
 * shell around the open page.
 */
import type { Html } from "@effect/ui/html"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { ToastRegions } from "@maple/views/kit/ToastView"
import { TooltipHostPortal } from "@maple/views/kit/TooltipHostView"
import * as Toast from "@maple/views/ui/toast"
import * as Tooltip from "@maple/views/ui/tooltip"
import * as TooltipHost from "@maple/views/ui/tooltip-host"
import { Array as Arr, Option, Redacted, String as Str } from "effect"
import { breadcrumbsOf, documentTitleOf, rendersShell } from "../../page/chrome"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { AppRoute, hrefOf, isPublicRoute } from "../../route"
import { BootSplash } from "../kit/BootSplash"
import { DashboardPage } from "../kit/DashboardPage"
import { ResourceNotFound } from "../kit/ResourceNotFound"
import { SignInPage } from "../pages/sign-in/SignInPage"
import { makeMountBridge } from "./bridge"
import { RootMessage, type RootModel } from "./model"
import { OnboardingScreen } from "./onboarding-view"
import type { NativePageEntry } from "./pages"
import {
	isBarePageRoute,
	onboardingInputsOf,
	openOnboardingKeyOf,
	pageContextOf,
	planGateOf,
	shellClerkOf,
} from "./session"
import { ShellView } from "./shell-view"

type H = Html.H<RootMessage>

const toToast = (message: Toast.Message) => RootMessage.GotToastMessage({ message })
const toTooltip = (message: Tooltip.Message) =>
	RootMessage.GotTooltipMessage({ message: TooltipHost.Message.GotTooltipMessage({ message }) })

const tooltipMount = makeMountBridge<RootMessage>("RootTooltipHostMount")

/** The app tooltip's portal, placed by the Foldkit tooltip's Mount through the bridge. */
const TooltipLayer = (h: H, model: RootModel) => {
	const tooltip = model.tooltip.tooltip
	return h.div.attrs({ class: "contents", "data-slot": "tooltip-host" }).children(
		TooltipHostPortal(
			h,
			model.tooltip,
			tooltipMount(
				`${tooltip.id}:${tooltip.triggerId}`,
				Tooltip.MountTooltip({
					id: tooltip.id,
					triggerId: tooltip.triggerId,
					side: tooltip.requestedSide,
					align: tooltip.requestedAlign,
					sideOffset: tooltip.sideOffset,
				}),
				toTooltip,
			),
			toTooltip(Tooltip.Message.PressedEscape()),
		),
	)
}

/** A route without its page up yet. */
const PageLoading = (h: H) =>
	VStack(h, { gap: "4", className: "p-4" })
		.attrs({ "aria-busy": "true", "aria-label": "Loading" })
		.children(
			Skeleton(h, { className: "h-7 w-48" }),
			...Arr.makeBy(6, () => Skeleton(h, { className: "h-10" })),
		)

const NotFound = (h: H) =>
	DashboardPage(h, { title: "Page not found", gap: "sm" }, [
		ResourceNotFound(h, {
			title: "The link may be out of date",
			description: "This page moved or never existed. Search with ⌘K, or start from Overview.",
			back: { href: "/", label: "Back to Overview" },
		}),
	])

/** The open page, the not-found body for an unknown path, or a skeleton while the page loads. */
const PageBody = (h: H, model: RootModel, entries: ReadonlyArray<NativePageEntry>) => {
	const page = model.page
	const entry = page === null ? undefined : Arr.findFirst(entries, (candidate) => candidate.id === page.id)
	const context = pageContextOf(model)
	if (page !== null && entry !== undefined && Option.isSome(entry) && Option.isSome(context))
		return (
			entry.value.view(h, page.islandKey, model.route, {
				context: context.value,
				media: {
					isMobile: model.shell.isMobile,
					isBelowSm: model.shell.isBelowSm,
					isBelowLg: model.shell.isFilterCollapsed,
				},
				...openRailOf(model),
			}) ?? PageLoading(h)
		)
	return model.route._tag === "NotFound" ? NotFound(h) : PageLoading(h)
}

const openRailOf = (model: RootModel): { readonly openRail?: "filters" | "right" } => {
	const shell = model.shell
	if (!shell.isFilterCollapsed) return {}
	if (shell.filterSheet.isOpen) return { openRail: "filters" }
	return shell.rightSheet.isOpen ? { openRail: "right" } : {}
}

/** The open page's top bar actions, when it has reported them. */
const PageActions = (h: H, model: RootModel, entries: ReadonlyArray<NativePageEntry>) => {
	const page = model.page
	if (page === null || page.topbar === null) return null
	const json = page.topbar
	return Option.match(
		Arr.findFirst(entries, (candidate) => candidate.id === page.id),
		{
			onNone: () => null,
			onSome: (entry) =>
				entry.topbar(h, page.islandKey, json, (event) =>
					RootMessage.EmittedTopbar({ islandKey: page.islandKey, event }),
				),
		},
	)
}

const Onboarding = (h: H, model: RootModel) =>
	Option.match(Option.all([openOnboardingKeyOf(model), onboardingInputsOf(model)]), {
		onNone: () => null,
		onSome: ([key, inputs]) =>
			OnboardingScreen(h, model.route, key, inputs, Option.getOrNull(pageContextOf(model))),
	})

const ShellRoute = (h: H, model: RootModel, entries: ReadonlyArray<NativePageEntry>) =>
	Option.match(pageContextOf(model), {
		onNone: () => [PageLoading(h)],
		onSome: (context) =>
			ShellView(h, {
				model,
				clerk: shellClerkOf(model),
				currentPath: Arr.headNonEmpty(Str.split(hrefOf(model.route), "?")),
				orgId: context.orgId,
				page: PageBody(h, model, entries),
				pageActions: PageActions(h, model, entries),
			}),
	})

const RouteView = (h: H, model: RootModel, entries: ReadonlyArray<NativePageEntry>) => {
	if (model.route._tag === "SignIn" && !isClerkAuthEnabled)
		return [
			SignInPage(h, {
				key: `sign-in-${model.signInVisit}`,
				onEmit: (event) => RootMessage.SignedIn({ token: Redacted.value(event.token) }),
			}),
		]
	const screen = Onboarding(h, model)
	if (screen !== null) return [screen]
	if (rendersShell(model.route)) return ShellRoute(h, model, entries)
	if (isBarePageRoute(model.route) && model.page !== null) return [PageBody(h, model, entries)]
	return [PageLoading(h)]
}

const Content = (h: H, model: RootModel, entries: ReadonlyArray<NativePageEntry>) => {
	switch (model.session._tag) {
		case "Resolving":
			return [BootSplash(h)]
		// A protected route renders nothing while the redirect to `/sign-in` is in flight.
		case "SignedOut":
			return isPublicRoute(model.route) ? RouteView(h, model, entries) : []
		case "SignedIn": {
			const gate = planGateOf(model)
			if (Option.exists(gate, (found) => found.isSplash)) return [BootSplash(h)]
			// The wrong-region screen replaces every route.
			if (Option.exists(gate, (found) => found.wrongRegion !== null)) {
				const screen = Onboarding(h, model)
				return screen === null ? [] : [screen]
			}
			return RouteView(h, model, entries)
		}
	}
}

export const rootView = (h: H, model: RootModel, entries: ReadonlyArray<NativePageEntry>) => [
	// The regions go first: they move themselves to <body>.
	...ToastRegions(h, model.toasts, toToast),
	TooltipLayer(h, model),
	...Content(h, model, entries),
]

/** The tab names the open page; a route with no page up yet is just "Maple". */
export const titleOf = (model: RootModel): string =>
	documentTitleOf(
		model.page !== null
			? model.page.breadcrumbs
			: AppRoute.matchOrElse(model.route, { NotFound: () => breadcrumbsOf(model.route) }, () => []),
	)
