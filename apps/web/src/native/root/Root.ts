// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The native root (Effect UI): one component on `#app` that owns the session, the route, the shell
 * and the open page, and mounts every registered page as a keyed child. Behind
 * `VITE_MAPLE_NATIVE_ROOT=1` until the switch (`docs/effect-ui-migration.md`, "Z1 plan").
 */
import { Component, Head, type View } from "effect/ui"
import { queryPersistenceLayer } from "../queries/persistence"
import { BrowserHost, Html } from "effect/ui/html"
import * as Toast from "@maple/views/ui/toast.helpers"
import { OrgId } from "@maple/domain"
import { Effect, Option, Schema } from "effect"
import { fromString as urlFromString } from "@/route/url"
import { initCustomer, readKnownToRenderApp } from "../model/onboarding/plan-gate"
import { readSessionToken } from "../../platform/auth-api"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import { ResourcesLive } from "../../platform/resources"
import { makeNativeRootTelemetry } from "../../platform/telemetry"
import { readEffectiveTimeZone } from "../../platform/time-zone"
import { AppRoute, urlToAppRoute } from "../../route"
import { checkSession, listenToNavigations, loadClerkSession, run, RunRootWork } from "./commands"
import { ClerkPhase, RootMessage, RootModel, Session } from "./model"
import { type NativePageEntry, PageChannels } from "./pages"
import { enterLabMode, isLabMode } from "./session"
import { initPreload } from "./preload"
import { initShell, type ShellClerk } from "./shell/state"
import { readShellFlags } from "./shell/storage"
import { settle } from "./steps"
import { rootSubscriptions } from "./subscriptions"
import { update } from "./update"
import { boundPagesOf, rootView, titleOf } from "./view"

/** The first Model, read before the first render (the Foldkit root's `flags` and `init`). */
export const readInitialModel: Effect.Effect<RootModel> = Effect.gen(function* () {
	const storedToken = yield* readSessionToken
	const hasStoredSession = Option.isSome(storedToken)
	const shellFlags = yield* readShellFlags
	const route = Option.match(urlFromString(window.location.href), {
		onNone: () => AppRoute.NotFound({ path: window.location.pathname }),
		onSome: urlToAppRoute,
	})
	return {
		route,
		session: isClerkAuthEnabled || hasStoredSession ? Session.Resolving() : Session.SignedOut(),
		clerk: isClerkAuthEnabled ? ClerkPhase.Loading() : ClerkPhase.Unused(),
		clerkSnapshot: null,
		customer: initCustomer(),
		knownToRenderApp: yield* readKnownToRenderApp,
		sessionTimeRange: null,
		timeZone: yield* readEffectiveTimeZone,
		shell: initShell(shellFlags),
		toasts: Toast.init("toasts"),
		toastActions: {},
		toastRootActions: {},
		page: null,
		parked: [],
		signInVisit: 0,
		isPaletteOpen: false,
		isShortcutsOpen: false,
		isConnectOpen: false,
		isSupportChannelOpen: false,
		preload: initPreload(),
	}
})

/** The root over `entries`: the registered pages, or a lab's one page. */
export const makeRoot = (
	entries: ReadonlyArray<NativePageEntry>,
	/** Drawn after the app (a lab's state bar). */
	trailing: (h: Html.H<RootMessage>) => View.Content<RootMessage> | null = () => null,
) => {
	const Made = Html.component({
		name: "MapleRoot",
		props: Schema.Struct({ initial: RootModel }),
		model: RootModel,
		message: RootMessage,
		// A revivable page is bound while it is open or parked, so Back finds it as it was left.
		children: ($) => boundPagesOf($.model, entries),
	}).make({
		init: ($) => {
			const model = $.props.initial
			if (isClerkAuthEnabled && !isLabMode())
				return $.set(model).run(run("LoadClerk", loadClerkSession))
			if (model.session._tag === "Resolving") return $.set(model).run(run("CheckSession", checkSession))
			const step = settle(entries)(model)
			return $.set(step.model).run(...step.commands)
		},
		update: ($, message) => {
			const step = update($.model, message, entries)
			return $.set(step.model).run(...step.commands)
		},
		subscriptions: ($) => rootSubscriptions($.model),
		head: ($) => [Head.title(titleOf($.model))],
		// One box-less root: the toast regions, the tooltip and the content sit in it as they sat in `#app`.
		view: (h, model) =>
			h.div.attrs({ class: "contents", "data-slot": "maple-root" }).children(
				...rootView(h, model, {
					entries,
					place: (islandKey) => {
						const placer = h.children[islandKey]
						return placer === undefined ? null : placer()
					},
				}),
				trailing(h),
			),
	})
	return Component.provide(Made, [RunRootWork.layer])
}

/**
 * `index.html`'s pre-paint splash sits in the container until the app draws. Foldkit replaced the
 * container's children; Effect UI mounts beside them, so the root takes it out once it has drawn.
 */
const removeBootShell = (container: HTMLElement) =>
	Effect.sync(() =>
		container.querySelectorAll(":scope > .maple-bootshell").forEach((shell) => shell.remove()),
	)

/** Mounts the native root on `container` for the app's lifetime. */
export const startNativeRoot = (container: HTMLElement, entries: ReadonlyArray<NativePageEntry>) => {
	const Root = makeRoot(entries)
	const telemetry = makeNativeRootTelemetry()
	listenToNavigations(telemetry.navigated)
	const program = Effect.gen(function* () {
		const initial = yield* readInitialModel
		yield* BrowserHost.mountEffect(Root, Effect.succeed({ initial }), container, { key: "maple-root" })
		yield* removeBootShell(container)
		return yield* Effect.never
	})
	return Effect.runFork(
		Effect.scoped(program).pipe(
			Effect.provide([ResourcesLive, PageChannels.layer, telemetry.layer, queryPersistenceLayer]),
		),
	)
}

export interface NativeLabOptions {
	readonly route: AppRoute
	readonly orgId: string
	/** The signed-in viewer the shell and page draw for; `null` is the self-hosted root. */
	readonly clerk: ShellClerk | null
	readonly stateBar?: ((h: Html.H<RootMessage>) => View.Content<RootMessage>) | undefined
}

/** A lab page in the real native shell: the root signed in to `orgId` on `route`, its one page mounted. */
export const startNativeLab = (container: HTMLElement, entry: NativePageEntry, options: NativeLabOptions) => {
	enterLabMode(options.clerk)
	const Root = makeRoot([entry], options.stateBar)
	const program = Effect.gen(function* () {
		const base = yield* readInitialModel
		const initial: RootModel = {
			...base,
			route: options.route,
			session: Session.SignedIn({ maybeOrgId: Option.some(OrgId.make(options.orgId)) }),
			clerk: ClerkPhase.Unused(),
		}
		yield* BrowserHost.mountEffect(Root, Effect.succeed({ initial }), container, {
			key: "maple-lab-root",
		})
		yield* removeBootShell(container)
		return yield* Effect.never
	})
	return Effect.runFork(Effect.scoped(program).pipe(Effect.provide([ResourcesLive, PageChannels.layer])))
}
