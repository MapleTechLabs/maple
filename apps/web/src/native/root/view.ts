// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native root's view, as the Foldkit root's `view.ts`: the toast regions and the app tooltip
 * first, then the boot splash, an onboarding or auth screen, the self-hosted sign-in, or the
 * shell around the open page.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { ToastRegions } from "@maple/views/kit/ToastView"
import * as Toast from "@maple/views/ui/toast.helpers"
import { Array as Arr, Option, Redacted, String as Str } from "effect"
import { breadcrumbsOf, documentTitleOf, rendersShell } from "../../page/chrome"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { AppRoute, hrefOf, isPublicRoute } from "../../route"
import { BootSplash } from "../kit/BootSplash"
import { DashboardPage } from "../kit/DashboardPage"
import { ResourceNotFound } from "../kit/ResourceNotFound"
import { SignInPage } from "../pages/sign-in/SignInPage"
import type { RootServices } from "./commands"
import { RootMessage, type RootModel } from "./model"
import { OnboardingScreen } from "./onboarding-view"
import type { NativePageEntry } from "./pages"
import {
	isBarePageRoute,
	mediaOf,
	onboardingInputsOf,
	openOnboardingKeyOf,
	pageContextOf,
	planGateOf,
	shellClerkOf,
} from "./session"
import { ShellView } from "./shell-view"

type H = Html.H<RootMessage>

/**
 * The registered pages, and the root view's keep-alive block (`h.keepAlive` with `isLivePage`): a
 * page written with its `s` lives while it is open or parked.
 */
export interface Pages {
	readonly entries: ReadonlyArray<NativePageEntry>
	readonly keep: (
		content: (s: H) => View.Content<RootMessage, RootServices>,
	) => View.Content<RootMessage, RootServices>
}

const toToast = (message: Toast.Message) => RootMessage.GotToastMessage({ message })
/** A route without its page up yet. */
const PageLoading = (h: H) =>
	VStack(h, { gap: "4", className: "p-4" })
		.attrs({ "aria-busy": "true", "aria-label": "Loading" })
		.children(
			Skeleton(h, { className: "h-7 w-48" }),
			...Arr.makeBy(6, () => Skeleton(h, { className: "h-10" })),
		)

/** The body for a path no page owns. */
export const NotFound = <M>(h: Html.H<M>) =>
	DashboardPage(h, { title: "Page not found", gap: "sm" }, [
		ResourceNotFound(h, {
			title: "The link may be out of date",
			description: "This page moved or never existed. Search with ⌘K, or start from Overview.",
			back: { href: "/", label: "Back to Overview" },
		}),
	])

/** Whether the page instance `key` stays alive: the open one, or one parked to revive. */
export const isLivePage = (model: RootModel, key: string): boolean =>
	model.page?.islandKey === key || Arr.some(model.parked, (parked) => parked.islandKey === key)

/**
 * The open page, the not-found body for an unknown path, or a skeleton while the page loads. A
 * revivable page is written kept alive: left, it keeps its Model, queries and DOM while parked.
 */
const PageBody = (h: H, model: RootModel, pages: Pages) =>
	pages.keep((s) => {
		const page = model.page
		const entry =
			page === null ? undefined : Arr.findFirst(pages.entries, (candidate) => candidate.id === page.id)
		const context = pageContextOf(model)
		if (page !== null && entry !== undefined && Option.isSome(entry) && Option.isSome(context))
			return (
				entry.value.view(entry.value.isRevivable ? s : h, page.islandKey, model.route, {
					context: context.value,
					media: mediaOf(model),
					...openRailOf(model),
				}) ?? PageLoading(h)
			)
		return model.route._tag === "NotFound" ? NotFound(h) : PageLoading(h)
	})

const openRailOf = (model: RootModel): { readonly openRail?: "filters" | "right" } => {
	const shell = model.shell
	return !shell.isFilterCollapsed || shell.openRail === null ? {} : { openRail: shell.openRail }
}

/** The open page's top bar actions, when it has reported them. */
const PageActions = (h: H, model: RootModel, pages: Pages) => {
	const page = model.page
	if (page === null || page.topbar === null) return null
	const json = page.topbar
	return Option.match(
		Arr.findFirst(pages.entries, (candidate) => candidate.id === page.id),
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

const ShellRoute = (h: H, model: RootModel, pages: Pages) =>
	Option.match(pageContextOf(model), {
		onNone: () => [PageLoading(h)],
		onSome: (context) =>
			ShellView(h, {
				model,
				clerk: shellClerkOf(model),
				currentPath: Arr.headNonEmpty(Str.split(hrefOf(model.route), "?")),
				orgId: context.orgId,
				page: PageBody(h, model, pages),
				pageActions: PageActions(h, model, pages),
			}),
	})

const RouteView = (h: H, model: RootModel, pages: Pages) => {
	if (model.route._tag === "SignIn" && !isClerkAuthEnabled)
		return [
			SignInPage(h, {
				key: `sign-in-${model.signInVisit}`,
				onEmit: (event) => RootMessage.SignedIn({ token: Redacted.value(event.token) }),
			}),
		]
	const screen = Onboarding(h, model)
	if (screen !== null) return [screen]
	if (rendersShell(model.route)) return ShellRoute(h, model, pages)
	if (isBarePageRoute(model.route) && model.page !== null) return [PageBody(h, model, pages)]
	return [PageLoading(h)]
}

const Content = (h: H, model: RootModel, pages: Pages) => {
	switch (model.session._tag) {
		case "Resolving":
			return [BootSplash(h)]
		// A protected route renders nothing while the redirect to `/sign-in` is in flight.
		case "SignedOut":
			return isPublicRoute(model.route) ? RouteView(h, model, pages) : []
		case "SignedIn": {
			const gate = planGateOf(model)
			if (Option.exists(gate, (found) => found.isSplash)) return [BootSplash(h)]
			// The wrong-region screen replaces every route.
			if (Option.exists(gate, (found) => found.wrongRegion !== null)) {
				const screen = Onboarding(h, model)
				return screen === null ? [] : [screen]
			}
			return RouteView(h, model, pages)
		}
	}
}

export const rootView = (h: H, model: RootModel, pages: Pages) => [
	// The regions go first: they move themselves to <body>.
	...ToastRegions(h, model.toasts, toToast),
	// The app's one tooltip: every `tooltipTrigger` opens it.
	AppTooltip(h, { key: "app-tooltip" }),
	...Content(h, model, pages),
]

/** The tab names the open page; a route with no page up yet is just "Maple". */
export const titleOf = (model: RootModel): string =>
	documentTitleOf(
		model.page !== null
			? model.page.breadcrumbs
			: AppRoute.matchOrElse(model.route, { NotFound: () => breadcrumbsOf(model.route) }, () => []),
	)
