import { Option } from "effect"
import { NATIVE_FILTER_RAIL_ATTRIBUTE, NATIVE_RIGHT_RAIL_ATTRIBUTE } from "@maple/views/kit/page-rails.helpers"
import { Menu } from "./menu"
import { initShell as init, type ShellState as Model, type ShellClerk } from "../root/shell/state"
import { clerkUser } from "./menus-fixtures"

// The shell frame's states, shared by the frame's parity test (Foldkit baseline and Effect UI port).

export interface FrameState {
	readonly name: string
	readonly currentPath: string
	readonly clerk: ShellClerk | null
	readonly model: Partial<Model>
	/** The page's rails below `lg`, as the page body's markers (a native page reports them). */
	readonly rails: Readonly<{ filters: string | null; right: boolean }> | null
}

const base: Omit<FrameState, "name"> = { currentPath: "/services", clerk: null, model: {}, rails: null }

export const FRAME_STATES: ReadonlyArray<FrameState> = [
	{ ...base, name: "expanded" },
	{ ...base, name: "rail", currentPath: "/settings", model: { isSidebarOpen: false } },
	{ ...base, name: "rail-instant", model: { isSidebarOpen: false, isSidebarToggleInstant: true } },
	{ ...base, name: "sources", currentPath: "/sources" },
	{ ...base, name: "mobile", model: { isMobile: true, isFilterCollapsed: true, isBelowSm: true } },
	{
		...base,
		name: "mobile-nav-open",
		model: { isMobile: true, isMobileNavOpen: true, isFilterCollapsed: true, isBelowSm: true },
	},
	{
		...base,
		name: "below-lg-rails",
		currentPath: "/logs",
		model: { isFilterCollapsed: true },
		rails: { filters: null, right: true },
	},
	{
		...base,
		name: "below-lg-named-filters",
		currentPath: "/logs",
		model: { isFilterCollapsed: true },
		rails: { filters: "Fields", right: false },
	},
	{ ...base, name: "app-outdated", model: { isAppOutdated: true } },
	{
		...base,
		name: "user-menu-open",
		model: { openMenu: Option.some({ menu: Menu.User(), maybePosition: Option.none() }) },
	},
	{
		...base,
		name: "analyst",
		clerk: { ...clerkUser("ana@acme.com"), maybeGrants: Option.some(["telemetry:read"]) },
	},
]

export const frameModelOf = (state: FrameState): Model => ({
	...init({
		isMobile: false,
		theme: "light",
		pinnedNamespaces: {},
		dashboardFavorites: [],
		// The iPhone prompt is held by its own baselines.
		iosPromptDismissedUsers: ["user_1"],
	}),
	maybeOrgId: Option.some("org_acme"),
	...state.model,
})

/** The page body's attributes: its id, and below `lg` the rail markers the shell reads. */
export const pageAttributesOf = (state: FrameState): ReadonlyArray<readonly [string, string]> => [
	["id", "main-content"],
	...(state.rails?.filters === null || state.rails === null
		? []
		: [[NATIVE_FILTER_RAIL_ATTRIBUTE, state.rails.filters] as const]),
	...(state.rails?.right === true ? [[NATIVE_RIGHT_RAIL_ATTRIBUTE, ""] as const] : []),
]

export const BREADCRUMBS = [{ label: "Services", href: "/services" }, { label: "checkout" }]
