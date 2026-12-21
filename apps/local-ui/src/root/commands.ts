/** What Local's root does outside its Model: the URL, storage, the theme, the server probe. */
import { Command, Component, Query } from "effect/ui"
import { writeLocalStorage } from "@maple/ui/lib/local-storage"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Clock, Duration, Effect, Schema } from "effect"
import type { HttpClient } from "effect/http"
import { fetchSignalPresence, PRESENCE_STALE_MS, PresenceResult } from "../data/signal-presence"
import { RANGE_STORAGE_KEY, Theme } from "../env"
import { probeServer } from "../server/probe"
import { RootRequests } from "../requests"
import { RootMessage } from "./model"

/** `navigate(path, query, { replace })`: page moves push, in-place filter tweaks replace. */
export const NavigateHash = Command.make(
	"local/NavigateHash",
	{ args: { hash: Schema.String, isReplace: Schema.Boolean } },
	({ hash, isReplace }) =>
		Effect.sync(() => {
			// Both fire `hashchange`, which the root follows.
			if (isReplace) window.location.replace(hash)
			else window.location.hash = hash
			return Component.noop
		}),
)

/** History back within the app. */
export const GoBackInHistory = Command.make("local/GoBackInHistory", {}, () =>
	Effect.sync(() => {
		history.back()
		return Component.noop
	}),
)

/** A page outside the app (the self-hosted server's sign-in) is a full navigation. */
export const LoadExternal = Command.make(
	"local/LoadExternal",
	{ args: { href: Schema.String } },
	({ href }) =>
		Effect.sync(() => {
			window.location.assign(href)
			return Component.noop
		}),
)

/** The remembered range for pages opened without one. */
export const SaveRange = Command.make("local/SaveRange", { args: { range: Schema.String } }, ({ range }) =>
	Effect.as(
		Effect.sync(() => writeLocalStorage(RANGE_STORAGE_KEY, range)),
		Component.noop,
	),
)

/** The sidebar's open state, kept in a cookie for a week. */
export const SaveSidebarState = Command.make(
	"local/SaveSidebarState",
	{ args: { isOpen: Schema.Boolean } },
	({ isOpen }) =>
		Effect.sync(() => {
			document.cookie = `sidebar_state=${String(isOpen)}; path=/; max-age=${Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 7)}`
			return Component.noop
		}),
)

/** Apply the OS theme the way `setTheme(theme, { persist: false })` does. */
export const ApplyTheme = Command.make("local/ApplyTheme", { args: { theme: Theme } }, ({ theme }) =>
	Effect.sync(() => {
		const root = document.documentElement
		root.classList.remove("light", "dark")
		root.classList.add(theme)
		root.style.colorScheme = theme
		return Component.noop
	}),
)

/** The page's search, tagged `data-shortcut-focus="search"`, focused and selected. */
export const FocusShortcutSearch = Command.make("local/FocusShortcutSearch", {}, () =>
	Effect.sync(() => {
		const target = document.querySelector('[data-shortcut-focus="search"]')
		if (target instanceof HTMLInputElement) {
			target.focus()
			target.select()
		}
		return Component.noop
	}),
)

/** Move keyboard focus to `#main-content` without overwriting the hash route. */
export const FocusMainContent = Command.make("local/FocusMainContent", {}, () =>
	Effect.sync(() => {
		document.getElementById("main-content")?.focus()
		return Component.noop
	}),
)

/** The stale-data notice's Try again: every mounted page refetches as its own Refresh does. */
export class RefreshPages extends Command.Service<RefreshPages>()("local/RefreshPages", {}) {
	static readonly layer = this.toLayer(
		Effect.map(Effect.service(RootRequests), (root) => () => root.requestRefresh),
	)
}

/** The pages' requests, for the root's Subscription. */
export const rootRequests = Effect.map(Effect.service(RootRequests), (root) => root.requests)

/** One server status probe; the answer comes back with the clock it was read at. */
export class ProbeServer extends Command.Service<ProbeServer>()("local/ProbeServer", {
	args: { apiBase: Schema.String },
	success: RootMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<HttpClient.HttpClient>(),
			(context) =>
				({ apiBase }) =>
					Effect.gen(function* () {
						const outcome = yield* probeServer(apiBase)
						const checkedAtMs = yield* Clock.currentTimeMillis
						return RootMessage.CompletedProbe({ outcome, checkedAtMs })
					}).pipe(Effect.provideContext(context)),
		),
	)
}

/** The wait before the next probe; a newer probe's version retires it. */
export const WaitBeforeProbe = Command.make(
	"local/WaitBeforeProbe",
	{ args: { version: Schema.Finite, delayMs: Schema.Finite } },
	({ version, delayMs }) =>
		Effect.as(Effect.sleep(Duration.millis(delayMs)), RootMessage.ElapsedProbeDelay({ version })),
)

/**
 * Signal presence (`useSignalPresence`): whether the store holds each signal anywhere in the widest
 * range. Reused for `staleTime`; a refresh in place bumps `version` to read it again.
 */
export class ReadSignalPresence extends Query.Service<ReadSignalPresence>()("local/ReadSignalPresence", {
	args: { apiBase: Schema.String, version: Schema.Finite },
	success: PresenceResult,
	error: LoadFailure,
	staleTime: Duration.millis(PRESENCE_STALE_MS),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<HttpClient.HttpClient>(),
			(context) =>
				({ apiBase }) =>
					fetchSignalPresence(apiBase).pipe(Effect.provideContext(context)),
		),
	)
}

export const rootCommandLayers = [RefreshPages.layer, ProbeServer.layer, ReadSignalPresence.layer] as const
