/**
 * The shell's event streams: the three viewport queries, the sidebar and global keyboard
 * shortcuts, the dashboards' favorites, and the on-call pill's timer, wakes and schedule writes.
 * Each reads `window`/`document` only when subscribed, so importing it needs no DOM.
 */
import { isDialogOpen, isEditableTarget, pressedKey } from "@maple/ui/lib/keyboard"
import { eventsFilterMap, eventsFilterMapPreventDefault } from "@maple/views/lib/dom-events"
import { Number as Num, Clock, Duration, Effect, Option, Stream, String as Str } from "effect"
import { ONCALL_CHANGED_EVENT } from "../../pages/alerts/model/shared/oncall-schedules"
import { hasUnsavedEdits } from "../../kit/save-bar"
import { DASHBOARD_FAVORITES_EVENT, readDashboardFavorites } from "./favorites"
import { ShellMessage } from "./message"
import { FILTER_COLLAPSED_QUERY, MOBILE_QUERY, SMALL_QUERY } from "./storage"

/** A media query's matches, now and on every change. */
const mediaMatches = (query: string): Stream.Stream<boolean> =>
	Stream.suspend(() => {
		const list = window.matchMedia(query)
		return Stream.concat(
			Stream.succeed(list.matches),
			Stream.map(
				Stream.fromEventListener<MediaQueryListEvent>(list, "change"),
				(event) => event.matches,
			),
		)
	})

export const viewportChanges = Stream.map(mediaMatches(MOBILE_QUERY), (isMobile) =>
	ShellMessage.ChangedViewport({ isMobile }),
)

export const filterViewportChanges = Stream.map(mediaMatches(FILTER_COLLAPSED_QUERY), (isCollapsed) =>
	ShellMessage.ChangedFilterViewport({ isCollapsed }),
)

export const smallViewportChanges = Stream.map(mediaMatches(SMALL_QUERY), (isBelowSm) =>
	ShellMessage.ChangedSmallViewport({ isBelowSm }),
)

/** The sidebar's ⌘B / Ctrl+B toggle; cancelled inside the dispatch, so the browser's own ⌘B is not. */
export const sidebarShortcut: Stream.Stream<ShellMessage> = eventsFilterMapPreventDefault({
	target: () => window,
	type: "keydown",
	filterMapEvent: (event) =>
		event.key === "b" && (event.metaKey || event.ctrlKey)
			? Option.some(ShellMessage.PressedSidebarShortcut())
			: Option.none(),
})

/**
 * Mod+K opens the palette anywhere, Mod+S presses the save bar's Save (in a field too) when the page
 * shows one; `?`, `T` and `/` only outside fields and dialogs, and not after an element handled the key.
 * Runs inside the keydown's dispatch: the `preventDefault` keeps the browser's own Mod+K, Mod+S (Save
 * page) and `/` (quick find), and `defaultPrevented` is what the elements' handlers did before it.
 */
const shortcutOf = (event: KeyboardEvent): ShellMessage | null => {
	const key = Str.toLowerCase(pressedKey(event))
	if ((event.metaKey || event.ctrlKey) && key === "k") {
		event.preventDefault()
		return ShellMessage.PressedPaletteShortcut()
	}
	if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === "s") {
		if (isDialogOpen() || !hasUnsavedEdits()) return null
		// The browser's "Save page" is never what Mod+S means while edits are unsaved.
		event.preventDefault()
		return ShellMessage.PressedSaveShortcut()
	}
	if (
		event.defaultPrevented ||
		isEditableTarget(event.target) ||
		isDialogOpen() ||
		event.metaKey ||
		event.ctrlKey ||
		event.altKey
	)
		return null
	const message =
		event.key === "?"
			? ShellMessage.PressedShortcutsKey()
			: key === "t"
				? ShellMessage.PressedThemeKey()
				: event.key === "/"
					? ShellMessage.PressedFocusSearchKey()
					: null
	if (message !== null) event.preventDefault()
	return message
}

export const globalShortcuts: Stream.Stream<ShellMessage> = eventsFilterMap({
	target: () => document,
	type: "keydown",
	filterMapEvent: (event) => Option.fromNullishOr(shortcutOf(event)),
})

/** Emits nothing: the browser's leave prompt on reload or tab close while a save bar is up. */
export const unsavedEditsPrompt: Stream.Stream<never> = eventsFilterMapPreventDefault({
	target: () => window,
	type: "beforeunload",
	filterMapEvent: () => (hasUnsavedEdits() ? Option.some(undefined) : Option.none()),
}).pipe(Stream.drain)

/** The list starred or unstarred a dashboard. */
export const favoritesChanges: Stream.Stream<ShellMessage> = Stream.suspend(() =>
	Stream.fromEventListener(window, DASHBOARD_FAVORITES_EVENT),
).pipe(Stream.map(() => ShellMessage.ChangedDashboardFavorites({ favorites: readDashboardFavorites() })))

/** Waits until the pill's next read is due. */
export const onCallTimer = (atMs: number): Stream.Stream<ShellMessage> =>
	Stream.fromEffect(
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			yield* Effect.sleep(Duration.millis(Num.ReducerMax.combine(0, Num.subtract(atMs, now))))
			return ShellMessage.ElapsedOnCallTimer({ nowMs: yield* Clock.currentTimeMillis })
		}),
	)

/** The tab came back into view or focus (a handoff may have passed while it slept). */
export const onCallWakes: Stream.Stream<ShellMessage> = Stream.suspend(() =>
	Stream.merge(
		Stream.map(Stream.fromEventListener(window, "focus"), () => true),
		Stream.map(
			Stream.fromEventListener(document, "visibilitychange"),
			() => document.visibilityState === "visible",
		),
	),
).pipe(
	Stream.filter((isAwake) => isAwake),
	Stream.mapEffect(() => Clock.currentTimeMillis),
	Stream.map((nowMs) => ShellMessage.WokeOnCall({ nowMs })),
)

/** A page wrote a schedule or an override. */
export const onCallChanges: Stream.Stream<ShellMessage> = Stream.suspend(() =>
	Stream.fromEventListener(window, ONCALL_CHANGED_EVENT),
).pipe(Stream.map(() => ShellMessage.ChangedOnCallSchedules()))
