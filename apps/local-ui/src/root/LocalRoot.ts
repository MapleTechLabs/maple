/**
 * Maple Local's root: the hash route, the frame around the open page, the server probe and the
 * shared signal presence. Pages ask for navigation and the rest through `native/requests`.
 */
import { Subscription } from "effect/ui"
import { Html, HtmlSubscription } from "effect/ui/html"
import { Number as Num, Effect, Option, Queue, Stream, String as Str } from "effect"
import { MOBILE_QUERY } from "../env"
import { parseLocation, parseRoute } from "../route"
import { nextProbeDelayMs, nextServerState } from "../server/derive"
import { LOGIN_PATH } from "../server/state"
import {
	ApplyTheme,
	FocusMainContent,
	FocusShortcutSearch,
	GoBackInHistory,
	LoadExternal,
	NavigateHash,
	ProbeServer,
	ReadSignalPresence,
	RefreshPages,
	rootRequests,
	SaveRange,
	SaveSidebarState,
	WaitBeforeProbe,
} from "./commands"
import { Frame, sectionQuery } from "./frame/Frame"
import { RootMessage, RootModel, RootProps } from "./model"
import { Page } from "./pages"
import { canGoBack, initialRootModel, pageContextOf, trackVisit } from "./root-state"

const SIDEBAR_KEYBOARD_SHORTCUT = "b"

/** The fragment without its `#`, as `hashchange` leaves it. */
export const currentHash = (): string => Str.slice(1)(window.location.hash)

const hashChanges: Stream.Stream<RootMessage> = Stream.callback<RootMessage>((queue) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const listener = () => Queue.offerUnsafe(queue, RootMessage.ChangedHash({ hash: currentHash() }))
			window.addEventListener("hashchange", listener)
			return listener
		}),
		(listener) => Effect.sync(() => window.removeEventListener("hashchange", listener)),
	).pipe(Effect.andThen(Effect.never)),
)

const RootDef = Html.component({
	name: "LocalRoot",
	props: RootProps,
	model: RootModel,
	message: RootMessage,
	queries: {
		presence: {
			query: ReadSignalPresence,
			args: ({ props, model }) =>
				model.isPresenceWanted
					? { apiBase: props.env.apiBase, version: model.presenceVersion }
					: undefined,
		},
	},
})

export const LocalRootNoDeps = RootDef.make({
	init: ($) =>
		$.set(initialRootModel($.props)).run(
			ApplyTheme.make({ theme: $.props.theme }),
			ProbeServer.make({ apiBase: $.props.env.apiBase }),
		),
	update: ($, message) => {
		const model = $.model
		/** Start a probe now, retiring any pending timer. */
		const probe = (next: RootModel) =>
			next.isProbing
				? $.set(next)
				: $.set({ ...next, isProbing: true, probeVersion: Num.increment(next.probeVersion) }).run(
						ProbeServer.make({ apiBase: $.props.env.apiBase }),
					)
		const toggleSidebar = () => {
			if (model.isMobile) return { ...model, isSidebarOpenMobile: !model.isSidebarOpenMobile }
			const isOpen = !model.isSidebarOpen
			return $.set({ ...model, isSidebarOpen: isOpen }).run(SaveSidebarState.make({ isOpen }))
		}
		const navigate = (next: RootModel, hash: string, isReplace: boolean) =>
			$.set({ ...next, isReplacing: isReplace }).run(NavigateHash.make({ hash, isReplace }))
		return RootMessage.match(message, {
			ChangedHash: ({ hash }) => ({
				...model,
				location: parseLocation(hash),
				visited: trackVisit(model.visited, hash, model.isReplacing),
				isReplacing: false,
				// A followed nav link closes the sheet.
				isSidebarOpenMobile: false,
			}),
			GotRequest: ({ request }) => {
				switch (request._tag) {
					case "RequestedNavigation":
						return navigate(model, request.hash, request.isReplace)
					case "RequestedBack":
						return canGoBack(model.visited)
							? $.run(GoBackInHistory.make())
							: navigate(model, request.fallbackHash, false)
					case "RememberedRange":
						return navigate({ ...model, rememberedRange: request.range }, request.hash, true).run(
							SaveRange.make({ range: request.range }),
						)
					case "RequestedSignalPresence":
						return model.isPresenceWanted ? model : { ...model, isPresenceWanted: true }
					case "RefetchedInPlace":
						return probe({ ...model, presenceVersion: Num.increment(model.presenceVersion) })
				}
			},
			CompletedProbe: ({ outcome, checkedAtMs }) => {
				// A self-hosted server with an access token answers 401 once the session is gone.
				if (outcome._tag === "Rejected" && outcome.status === 401 && !$.props.env.isHosted)
					return $.run(LoadExternal.make({ href: LOGIN_PATH }))
				const server = nextServerState(model.server, outcome, checkedAtMs)
				const version = Num.increment(model.probeVersion)
				return $.set({
					...model,
					server: Option.some(server),
					isProbing: false,
					probeVersion: version,
					hasIngested: model.hasIngested || server.lastIngestAtMs !== null,
				}).run(WaitBeforeProbe.make({ version, delayMs: nextProbeDelayMs(server) }))
			},
			ElapsedProbeDelay: ({ version }) => (version === model.probeVersion ? probe(model) : model),
			ClickedRetryConnection: () => probe(model),
			// Probe now and refetch the open page (`refetchQueries(["local"])`).
			ClickedRetryStaleData: () => probe(model).run(RefreshPages.make()),
			ClickedToggleSidebar: toggleSidebar,
			PressedSidebarShortcut: toggleSidebar,
			PressedFocusSearchKey: () => $.run(FocusShortcutSearch.make()),
			ClickedSkipToMain: () => $.run(FocusMainContent.make()),
			ChangedViewport: ({ isMobile }) => ({ ...model, isMobile, isSidebarOpenMobile: false }),
			DismissedMobileNav: () => ({ ...model, isSidebarOpenMobile: false }),
			ChangedConnectOpen: ({ open }) => ({ ...model, isConnectOpen: open }),
			SelectedInstallMethod: ({ method }) => ({ ...model, installMethod: method }),
			ChangedColorScheme: ({ theme }) => $.run(ApplyTheme.make({ theme })),
		})
	},
	subscriptions: () => [
		Subscription.make("root-hash", hashChanges),
		Subscription.make(
			"root-requests",
			Stream.unwrap(
				Effect.map(rootRequests, (requests) =>
					Stream.map(requests, (request) => RootMessage.GotRequest({ request })),
				),
			),
		),
		HtmlSubscription.onMediaQuery("(prefers-color-scheme: light)", (prefersLight) =>
			RootMessage.ChangedColorScheme({ theme: prefersLight ? "light" : "dark" }),
		),
		HtmlSubscription.onMediaQuery(MOBILE_QUERY, (isMobile) => RootMessage.ChangedViewport({ isMobile })),
		HtmlSubscription.onDocument(
			"keydown",
			({ key, meta, ctrl, alt, editable, defaultPrevented, modal }) => {
				// The sidebar's ⌘B / Ctrl+B (`SidebarProvider`).
				if (key === SIDEBAR_KEYBOARD_SHORTCUT && (meta || ctrl))
					return RootMessage.PressedSidebarShortcut()
				// `/` outside fields and dialogs, as the dashboard binds it: the page's search takes focus.
				if (key !== "/" || defaultPrevented || meta || ctrl || alt || editable || modal)
					return undefined
				return RootMessage.PressedFocusSearchKey()
			},
			{ preventDefault: true },
		),
	],
	view: (h, model) => {
		const props = h.props
		const route = parseRoute(model.location.path)
		const page = Page(h, route, { context: pageContextOf(props, model, h.queries.presence) })
		return Frame(
			h,
			{
				route,
				location: model.location,
				linkQuery: sectionQuery(model.location, model.rememberedRange),
				rememberedRange: model.rememberedRange,
				timeFormat: props.timeFormat,
				env: props.env,
				server: model.server,
				isSidebarOpen: model.isSidebarOpen,
				isMobile: model.isMobile,
				isSidebarOpenMobile: model.isSidebarOpenMobile,
				hasIngested: model.hasIngested,
				// Results were on screen once the server answered: a gone server keeps the views.
				hasCache: Option.exists(model.server, (server) => server.hasConnected),
				isConnectOpen: model.isConnectOpen,
				installMethod: model.installMethod,
				onConnectOpenChange: (open) => RootMessage.ChangedConnectOpen({ open }),
				onToggleSidebar: RootMessage.ClickedToggleSidebar(),
				onSelectInstall: (method) => RootMessage.SelectedInstallMethod({ method }),
				onRetryConnection: RootMessage.ClickedRetryConnection(),
				onRetryStaleData: RootMessage.ClickedRetryStaleData(),
				onDismissMobileNav: RootMessage.DismissedMobileNav(),
				onSkipToMain: RootMessage.ClickedSkipToMain(),
			},
			page,
		)
	},
})
