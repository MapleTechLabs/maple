import type { NavAudience } from "../../shell/nav"
import type { Context } from "../../shell/palette/update"

// The command palette's fixtures: what it reads from the shell, and the query typed.

export interface PaletteState {
	readonly name: string
	readonly query: string
	readonly serviceNames: ReadonlyArray<string>
	readonly audience: NavAudience
	readonly context: Context
}

const CONTEXT: Context = {
	dashboards: [{ id: "dash_1", name: "Checkout health", updated_at: "2026-10-19T10:00:00.000Z" }],
	favorites: ["dash_1"],
	theme: "light",
}

const base = { query: "", serviceNames: [], audience: "operator" as const, context: CONTEXT }

export const PALETTE_STATES: ReadonlyArray<PaletteState> = [
	{ ...base, name: "browse" },
	{ ...base, name: "browse-services", serviceNames: ["checkout", "api"] },
	{ ...base, name: "search", query: "trac" },
	{ ...base, name: "search-service", query: "check", serviceNames: ["checkout", "api"] },
	{ ...base, name: "no-results", query: "zzzzqq" },
	{ ...base, name: "analyst", audience: "analyst" },
	{ ...base, name: "dark", context: { ...CONTEXT, theme: "dark" } },
]
