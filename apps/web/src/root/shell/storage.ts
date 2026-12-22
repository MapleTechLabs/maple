/**
 * What the shell keeps in the browser: the theme, pins, folds, dismissals and remembered answers,
 * read once before the first render (`readShellFlags`) and written back as plain Effects.
 */
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import {
	decodeRememberedCustomer,
	REMEMBERED_BILLING_PREFIX,
	type RememberedBilling,
} from "../../kit/billing/remembered-billing"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Effect,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { readDashboardFavorites } from "./favorites"
import { NavSurface } from "./nav"
import { detectPlatform, Platform } from "./shortcuts"

/** `maple.global-namespace.<orgId>`. */
export const NAMESPACE_STORAGE_PREFIX = "maple.global-namespace."
/** `maple.infra-surfaces.<orgId>`: the org's last settled infra surfaces, JSON. */
export const INFRA_SURFACES_STORAGE_PREFIX = "maple.infra-surfaces."
/** The nav group ids the user folded, JSON. */
export const COLLAPSED_NAV_GROUPS_KEY = "maple.sidebar.collapsed-groups"
/** The theme key the app and the pre-paint script in index.html share. */
export const THEME_STORAGE_KEY = "maple-theme"
/** `maple.oncall.no-schedules.<orgId>`: when the org last answered with no schedules, epoch ms. */
export const NO_SCHEDULES_STORAGE_PREFIX = "maple.oncall.no-schedules."
/** `maple.ios-app-prompt.dismissed.<userId>`: that user closed the card here. */
export const IOS_PROMPT_STORAGE_PREFIX = "maple.ios-app-prompt.dismissed."
/** `maple.billing.trial-offer.dismissed.<orgId>`: the "your data is flowing" card ask was closed. */
export const TRIAL_OFFER_STORAGE_PREFIX = "maple.billing.trial-offer.dismissed."
/** `useSessionDismiss("quota-banner-approaching")`. */
export const QUOTA_DISMISS_KEY = "quota-banner-approaching"

/** `max-md`: below 768px the sidebar is a sheet. */
export const MOBILE_QUERY = "(max-width: 767px)"
/** Below `xl` (1280px) the page rails are sheets: docked sooner, they leave the page under 500px. */
export const FILTER_COLLAPSED_QUERY = "(max-width: 1279px)"
/** Below `lg` (1024px) an open sidebar leaves the page under two thirds of the window. */
export const NARROW_QUERY = "(max-width: 1023px)"
/** `useMediaQuery("max-sm")`, which a few page layouts branch on. */
export const SMALL_QUERY = "(max-width: 639px)"

export const Theme = Schema.Literals(["light", "dark"])
export type Theme = typeof Theme.Type

/** localStorage threw: disabled, full, or blocked by the browser. */
export class ShellStorageError extends Schema.TaggedError<ShellStorageError>()(
	"@maple/web/ShellStorageError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

/** Persisted shell state, read before the first render. */
export type ShellFlags = Readonly<{
	/** The `sidebar_state` cookie; absent is open, or collapsed below `lg`. */
	isSidebarOpen?: boolean
	isMobile: boolean
	isFilterCollapsed?: boolean
	isBelowSm?: boolean
	theme: Theme
	pinnedNamespaces: Readonly<Record<string, string>>
	dashboardFavorites: ReadonlyArray<string>
	collapsedNavGroups?: ReadonlyArray<string>
	noScheduleOrgs?: Readonly<Record<string, number>>
	rememberedSurfaces?: Readonly<Record<string, ReadonlyArray<NavSurface>>>
	rememberedBilling?: Readonly<Record<string, RememberedBilling>>
	isQuotaApproachingDismissed?: boolean
	iosPromptDismissedUsers?: ReadonlyArray<string>
	trialOfferDismissedOrgs?: ReadonlyArray<string>
	platform?: Platform
}>

const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeStrings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))
const decodeTheme = Schema.decodeUnknownOption(Theme)

/** Removes a key; storage that throws keeps it. */
const removeKey = (key: string, message: string) =>
	Effect.ignore(
		Effect.try({
			try: () => localStorage.removeItem(key),
			catch: (cause) => new ShellStorageError({ message, cause }),
		}),
	)

/** The `<html>` class the pre-paint script set, else storage, else dark (`use-theme`'s order). */
const readTheme = (): Theme => {
	const root = document.documentElement
	if (root.classList.contains("light")) return "light"
	if (root.classList.contains("dark")) return "dark"
	return Option.getOrElse(
		Option.flatMap(readLocalStorage(THEME_STORAGE_KEY), decodeTheme),
		() => "dark" as const,
	)
}

/** Every `<prefix><orgId>` entry whose value decodes, keyed by org. */
const readPrefixed = <A>(
	prefix: string,
	decode: (raw: string) => Option.Option<A>,
): Effect.Effect<Record<string, A>> =>
	Effect.try({
		try: () =>
			Rec.fromEntries(
				Arr.flatMap(
					Arr.filter(
						Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)),
						(key): key is string => key !== null && Str.startsWith(prefix)(key),
					),
					(key: string) =>
						Option.match(Option.flatMap(readLocalStorage(key), decode), {
							onNone: () => [],
							onSome: (value) => [[Str.slice(prefix.length)(key), value] as const],
						}),
				),
			),
		catch: (cause) => new ShellStorageError({ message: `Could not read ${prefix} entries`, cause }),
	}).pipe(Effect.orElseSucceed(() => ({})))

/** The folded nav groups; unreadable or blocked storage folds none. */
export const readCollapsedNavGroups = (): ReadonlyArray<string> =>
	Option.getOrElse(Option.flatMap(readLocalStorage(COLLAPSED_NAV_GROUPS_KEY), decodeStrings), () => [])

export const readQuotaApproachingDismissed: Effect.Effect<boolean> = Effect.sync(
	() => window.sessionStorage.getItem(QUOTA_DISMISS_KEY) === "1",
).pipe(Effect.orElseSucceed(() => false))

/** `SaveSidebarState`'s cookie; with no toggle saved, open unless the window is narrow (as Maple Local reads it). */
export const isSidebarOpenIn = (cookie: string, isNarrow: boolean): boolean => {
	const entries = Str.split("; ")(cookie)
	return isNarrow
		? Arr.contains(entries, "sidebar_state=true")
		: !Arr.contains(entries, "sidebar_state=false")
}

/** Persisted shell UI state, read once before the first render. */
export const readShellFlags: Effect.Effect<ShellFlags> = Effect.gen(function* () {
	const isMarked = (raw: string) => (raw === "1" ? Option.some(true) : Option.none())
	const dismissedIos = yield* readPrefixed(IOS_PROMPT_STORAGE_PREFIX, isMarked)
	const customers = yield* readPrefixed(REMEMBERED_BILLING_PREFIX, decodeRememberedCustomer)
	const nowMs = yield* Clock.currentTimeMillis
	const dismissedTrialOffers = yield* readPrefixed(TRIAL_OFFER_STORAGE_PREFIX, isMarked)
	return {
		isSidebarOpen: isSidebarOpenIn(document.cookie, window.matchMedia(NARROW_QUERY).matches),
		isMobile: window.matchMedia(MOBILE_QUERY).matches,
		isFilterCollapsed: window.matchMedia(FILTER_COLLAPSED_QUERY).matches,
		isBelowSm: window.matchMedia(SMALL_QUERY).matches,
		theme: readTheme(),
		pinnedNamespaces: yield* readPrefixed(NAMESPACE_STORAGE_PREFIX, (raw) =>
			raw.length > 0 ? Option.some(raw) : Option.none(),
		),
		dashboardFavorites: readDashboardFavorites(),
		collapsedNavGroups: readCollapsedNavGroups(),
		noScheduleOrgs: yield* readPrefixed(
			NO_SCHEDULES_STORAGE_PREFIX,
			Schema.decodeUnknownOption(Schema.NumberFromString),
		),
		rememberedSurfaces: yield* readPrefixed(
			INFRA_SURFACES_STORAGE_PREFIX,
			Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(NavSurface))),
		),
		// Stamped with this visit, so a trial counts its days from today.
		rememberedBilling: Rec.map(customers, (customer) => ({ customer, readAtMs: nowMs })),
		isQuotaApproachingDismissed: yield* readQuotaApproachingDismissed,
		iosPromptDismissedUsers: Rec.keys(dismissedIos),
		trialOfferDismissedOrgs: Rec.keys(dismissedTrialOffers),
		platform: detectPlatform(),
	}
})

// WRITES

/** Persist, then the `light`/`dark` class and `color-scheme` on `<html>`. */
export const saveTheme = (theme: Theme) =>
	Effect.sync(() => {
		writeLocalStorage(THEME_STORAGE_KEY, theme)
		const root = document.documentElement
		root.classList.remove("light", "dark")
		root.classList.add(theme)
		root.style.colorScheme = theme
	})

/** "All namespaces" removes the key. */
export const saveNamespace = (orgId: string, maybeNamespace: Option.Option<string>) => {
	const key = `${NAMESPACE_STORAGE_PREFIX}${orgId}`
	return Option.match(maybeNamespace, {
		onNone: () => removeKey(key, "Could not clear the namespace"),
		onSome: (namespace) => Effect.sync(() => writeLocalStorage(key, namespace)),
	})
}

/** Remembers the org's settled surfaces, so the next boot lays the sidebar out from them. */
export const saveInfraSurfaces = (orgId: string, surfaces: ReadonlyArray<string>) =>
	Effect.sync(() => writeLocalStorage(`${INFRA_SURFACES_STORAGE_PREFIX}${orgId}`, encodeStrings(surfaces)))

/** Remembers which nav groups are folded; storage that throws keeps them for this tab only. */
export const saveCollapsedNavGroups = (groups: ReadonlyArray<string>) =>
	Effect.sync(() => writeLocalStorage(COLLAPSED_NAV_GROUPS_KEY, encodeStrings(groups)))

/** Remembers an org's "no schedules" answer, or forgets it (`null`) once it has one. */
export const saveNoSchedules = (orgId: string, checkedAtMs: number | null) => {
	const key = `${NO_SCHEDULES_STORAGE_PREFIX}${orgId}`
	return checkedAtMs === null
		? removeKey(key, "Could not clear the on-call cache")
		: Effect.sync(() => writeLocalStorage(key, String(checkedAtMs)))
}

/** `SidebarProvider.setOpen`: the `sidebar_state` cookie (7 days), which `readShellFlags` reads at boot. */
export const saveSidebarState = (isOpen: boolean) =>
	Effect.sync(() => {
		document.cookie = `sidebar_state=${String(isOpen)}; path=/; max-age=${Num.multiply(Num.multiply(Num.multiply(60, 60), 24), 7)}`
	})

export const dismissQuotaBanner = Effect.ignore(
	Effect.sync(() => window.sessionStorage.setItem(QUOTA_DISMISS_KEY, "1")),
)

export const saveTrialOfferDismissed = (orgId: string) =>
	Effect.sync(() => writeLocalStorage(`${TRIAL_OFFER_STORAGE_PREFIX}${orgId}`, "1"))

export const saveIosPromptDismissed = (userId: string) =>
	Effect.sync(() => writeLocalStorage(`${IOS_PROMPT_STORAGE_PREFIX}${userId}`, "1"))
