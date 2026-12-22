/**
 * The native root's view, as the Foldkit root's `view.ts`: the toast regions and the app tooltip
 * first, then the boot splash, an onboarding or auth screen, the self-hosted sign-in, or the
 * shell around the open page.
 */
import type { Component, View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { ToastRegions } from "@maple/views/kit/ToastView"
import * as Toast from "@maple/views/kit/toast.helpers"
import { Array as Arr, Option, Record as Rec, Redacted, String as Str } from "effect"
import { breadcrumbsOf, documentTitleOf, rendersShell } from "../shell/chrome"
import { isClerkAuthEnabled } from "../platform/auth-mode"
import { AppRoute, hrefOf, isPublicRoute } from "../route"
import { BootSplash } from "../kit/BootSplash"
import { DashboardPage } from "../kit/DashboardPage"
import { ResourceNotFound } from "../kit/ResourceNotFound"
import { SignInPage } from "../pages/sign-in/SignInPage"
import type { RootServices } from "./commands"
import { RootMessage, type RootModel } from "./model"
import { onboardingScreen } from "./onboarding-loader"
import type { NativePageEnvelope } from "../context"
import { entryById, type HostedServices, type PageEntry } from "./pages"
import { ShellMessage } from "./shell/message"
import {
	isBarePageRoute,
	mediaOf,
	connectContextOf,
	onboardingInputsOf,
	openOnboardingKeyOf,
	pageContextOf,
	planGateOf,
	shellClerkOf,
} from "./session"
import { ShellView } from "./shell-view"

type H = Html.H<RootMessage>

/** The registered pages, and the root's placer for a revivable page bound under its instance key. */
export interface Pages {
	readonly entries: ReadonlyArray<PageEntry>
	readonly place: (islandKey: string) => View.Content<RootMessage, RootServices> | null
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

/** A lazy page chunk that failed to load (network drop or superseded deploy). */
const PageLoadFailed = (h: H, failure: LoadFailure) =>
	ErrorState(h, {
		failure,
		onRetry: RootMessage.RetriedPageChunk(),
		secondaryAction: {
			label: "Reload page",
			onClick: RootMessage.GotShellMessage({ message: ShellMessage.ClickedReload() }),
		},
	})

/** The body for a path no page owns. */
export const NotFound = <M>(h: Html.H<M>) =>
	DashboardPage(h, { title: "Page not found", gap: "sm" }, [
		ResourceNotFound(h, {
			title: "The link may be out of date",
			description: "This page moved or never existed. Search with ⌘K, or start from Overview.",
			back: { href: "/", label: "Back to Overview" },
		}),
	])

/** What every page is drawn with: the page context, the media flags and the rail held open. */
const envelopeOf = (model: RootModel): Option.Option<NativePageEnvelope> =>
	Option.map(pageContextOf(model), (context) => ({
		context,
		media: mediaOf(model),
		...openRailOf(model),
	}))

/**
 * The root's bound pages by instance key: the open page when it revives and the parked ones, each
 * drawn from the route it last showed. A bound page keeps its Model, queries and Commands while
 * parked, and its binding ends once it is neither open nor parked.
 */
export const boundPagesOf = (
	model: RootModel,
	entries: ReadonlyArray<PageEntry>,
): Record<string, Component.Bound<never, HostedServices>> =>
	Option.match(envelopeOf(model), {
		onNone: () => ({}),
		onSome: (envelope) =>
			Rec.fromEntries(
				Arr.flatMap([...(model.page === null ? [] : [model.page]), ...model.parked], (page) => {
					const route = page.islandKey === model.page?.islandKey ? model.route : page.route
					const entry = Option.filter(entryById(entries, page.id), (found) => found.isRevivable)
					const bound = Option.isSome(entry)
						? entry.value.bind(page.islandKey, route, envelope)
						: null
					return bound === null ? [] : [[page.islandKey, bound] as const]
				}),
			),
	})

/** The open page, the not-found body for an unknown path, a chunk load failure, or a skeleton while loading. */
const PageBody = (h: H, model: RootModel, pages: Pages) => {
	const page = model.page
	const entry = page === null ? Option.none() : entryById(pages.entries, page.id)
	const envelope = envelopeOf(model)
	if (page !== null && Option.isSome(entry) && Option.isSome(envelope))
		return (
			(entry.value.isRevivable
				? pages.place(page.islandKey)
				: entry.value.view(h, page.islandKey, model.route, envelope.value)) ?? PageLoading(h)
		)
	if (model.pageChunkLoad._tag === "Failed" && model.pageChunkLoad.routeTag === model.route._tag)
		return PageLoadFailed(h, model.pageChunkLoad.failure)
	return model.route._tag === "NotFound" ? NotFound(h) : PageLoading(h)
}

const openRailOf = (model: RootModel): { readonly openRail?: "filters" | "right" } => {
	const shell = model.shell
	return !shell.isFilterCollapsed || shell.openRail === null ? {} : { openRail: shell.openRail }
}

/** The open page's top bar actions, when it has reported them. */
const PageActions = (h: H, model: RootModel, pages: Pages) => {
	const page = model.page
	if (page === null || page.topbar === null) return null
	const json = page.topbar
	return Option.match(entryById(pages.entries, page.id), {
		onNone: () => null,
		onSome: (entry) =>
			entry.topbar(h, page.islandKey, json, (event) =>
				RootMessage.EmittedTopbar({ islandKey: page.islandKey, event }),
			),
	})
}

const Onboarding = (h: H, model: RootModel) =>
	Option.match(Option.all([openOnboardingKeyOf(model), onboardingInputsOf(model)]), {
		onNone: () => null,
		onSome: ([key, inputs]) => {
			const render = onboardingScreen.peek()
			if (render !== undefined)
				return render(h, model.route, key, inputs, Option.getOrNull(connectContextOf(model)))
			if (model.pageChunkLoad._tag === "Failed" && model.pageChunkLoad.routeTag === model.route._tag)
				return PageLoadFailed(h, model.pageChunkLoad.failure)
			return PageLoading(h)
		},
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
				hasSmartAlerts: context.hasSmartAlerts === true,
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
	if (isBarePageRoute(model.route)) return [PageBody(h, model, pages)]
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
