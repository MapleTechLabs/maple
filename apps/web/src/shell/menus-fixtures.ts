import { Option } from "effect"
import { Menu } from "./menu"
import {
	initShell as init,
	type ShellState as Model,
	NamespacesData,
	type ShellClerk,
} from "../root/shell/state"

// The shell menus' fixtures: a Foldkit shell Model and the Clerk session for each state.

export const clerkUser = (email: string | null): ShellClerk => ({
	maybeUserId: Option.some("user_1"),
	maybeUser: Option.some({ fullName: "Jane Cooper", email, imageUrl: "https://img.clerk.com/jane.png" }),
	maybeOrganization: Option.none(),
	memberships: [],
	customer: undefined,
	customerReadAtMs: 0,
	maybeGrants: Option.none(),
})

const NINE = ["api", "billing", "checkout", "edge", "frontend", "ingest", "payments", "search", "worker"]

export interface MenuState {
	readonly name: string
	readonly menu: Menu
	readonly clerk: ShellClerk | null
	readonly currentPath: string
	readonly model: Partial<Model>
}

const org = Menu.Org()
const withPin = (namespace: string): Partial<Model> => ({
	maybeOrgId: Option.some("org_1"),
	pinnedNamespaces: { org_1: namespace },
})

export const MENU_STATES: ReadonlyArray<MenuState> = [
	{ name: "user-guest", menu: Menu.User(), clerk: null, currentPath: "/", model: { theme: "dark" } },
	{ name: "user-clerk", menu: Menu.User(), clerk: clerkUser("jane@acme.com"), currentPath: "/", model: {} },
	{ name: "user-clerk-no-email", menu: Menu.User(), clerk: clerkUser(null), currentPath: "/", model: {} },
	{
		name: "support-clerk",
		menu: Menu.Support(),
		clerk: clerkUser("jane@acme.com"),
		currentPath: "/",
		model: {},
	},
	{ name: "support-self-hosted", menu: Menu.Support(), clerk: null, currentPath: "/", model: {} },
	{
		name: "org-loading",
		menu: org,
		clerk: null,
		currentPath: "/",
		model: { namespaces: NamespacesData.Loading() },
	},
	{
		name: "org-empty",
		menu: org,
		clerk: null,
		currentPath: "/",
		model: { namespaces: NamespacesData.Success({ data: [] }) },
	},
	{
		name: "org-list",
		menu: org,
		clerk: null,
		currentPath: "/",
		model: { ...withPin("checkout"), namespaces: NamespacesData.Success({ data: ["api", "checkout"] }) },
	},
	{
		name: "org-search",
		menu: org,
		clerk: null,
		currentPath: "/",
		model: { namespaces: NamespacesData.Success({ data: NINE }), namespaceQuery: "pa" },
	},
	{
		name: "org-no-match",
		menu: org,
		clerk: null,
		currentPath: "/",
		model: { namespaces: NamespacesData.Success({ data: NINE }), namespaceQuery: "zzz" },
	},
	{
		name: "org-unseen-pin",
		menu: org,
		clerk: null,
		currentPath: "/",
		model: { ...withPin("legacy"), namespaces: NamespacesData.Success({ data: ["api"] }) },
	},
	{
		name: "nav-section",
		menu: Menu.NavSection({ title: "Explore" }),
		clerk: null,
		currentPath: "/logs",
		model: {},
	},
]

export const modelOf = (state: MenuState): Model => ({
	...init({ isMobile: false, theme: "light", pinnedNamespaces: {}, dashboardFavorites: [] }),
	...state.model,
})
