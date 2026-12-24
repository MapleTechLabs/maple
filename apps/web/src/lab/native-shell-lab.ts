import type { Html } from "effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Option } from "effect"
import type { NativePageEntry } from "../root/pages"
import type { AppRoute } from "../route"
import type { NavStatus } from "../root/shell/nav"
import type { ShellClerk } from "../root/shell/state"
import type { LabEntry } from "./define"
import { type LabData, type ShellLabState, shellLabHref } from "./lab-state"

/** A signed-in analyst with nothing else read yet: all the shell needs to pick their sidebar. */
export const ANALYST_CLERK: ShellClerk = {
	maybeUserId: Option.none(),
	maybeUser: Option.none(),
	maybeOrganization: Option.none(),
	memberships: [],
	customer: undefined,
	customerReadAtMs: 0,
	maybeGrants: Option.some(Policy.grantsOf(["org:analyst"])),
}

/** What the lab needs of a page definition: its native entry (`defineNativePage`). */
export interface NativeShellLabPage {
	readonly native: NativePageEntry
}

const Pill = <M>(h: Html.H<M>, href: string, label: string, isCurrent: boolean) =>
	h.a
		.key(href)
		.attrs({
			href,
			"aria-current": isCurrent ? "page" : undefined,
			class: isCurrent
				? "shrink-0 rounded-full bg-background px-3 py-1 text-xs text-foreground"
				: "shrink-0 rounded-full px-3 py-1 text-xs text-muted-foreground",
		})
		.children(label)

/** The lab's own controls, floating over the page: Demo data / Worst case first, then the item. */
const StateBar = <M, Item extends string>(h: Html.H<M>, state: ShellLabState<Item>) =>
	h.div.class("pointer-events-none fixed inset-x-4 bottom-3 z-50 flex justify-center").children(
		h.nav
			.attrs({
				"aria-label": "Lab state",
				class: "pointer-events-auto flex max-w-full gap-2 overflow-x-auto rounded-full border bg-muted p-1 shadow-float",
			})
			.children(
				h.div
					.class("flex shrink-0 gap-0.5 border-r pr-2")
					.children(
						Pill(h, shellLabHref(state, { data: "demo" }), "Demo data", state.data === "demo"),
						Pill(h, shellLabHref(state, { data: "worst" }), "Worst case", state.data === "worst"),
					),
				h.div
					.class("flex gap-0.5")
					.children(
						...Arr.map(state.items, (item) =>
							Pill(h, shellLabHref(state, { item }), item, item === state.item),
						),
					),
			),
	)

/**
 * A lab entry for a routed page inside the real app shell, on the native root. `/lab/<path>?item=<state>&data=worst`
 * picks the state and the fixture; each load defines the page for that state (`page(item, data)`, a
 * `defineNativePage` over fixture Layers) and mounts it as the root does.
 */
export const nativeShellLab = <const Item extends string>(
	title: string,
	options: Readonly<{
		path: string
		/** The states `?item=` picks from; the first is the default. */
		items: readonly [Item, ...ReadonlyArray<Item>]
		/** The route the page is entered on; per item for a state the URL carries (an open dialog). */
		route: AppRoute | ((item: Item) => AppRoute)
		orgId: string
		page: (item: Item, data: LabData) => NativeShellLabPage
		/** The signed-in viewer the shell and page draw for (an analyst); the lab's default without. */
		clerk?: ShellClerk | undefined
		/** The sidebar's migration row for a state; none without. */
		migrationStatus?: ((item: Item) => NavStatus | null) | undefined
		/** `false` hides the Demo data / Worst case bar (a lab with one state and no fixture switch). */
		stateBar?: boolean | undefined
	}>,
): LabEntry => ({
	title,
	start: (container) => {
		const search = new URLSearchParams(window.location.search)
		const requested = search.get("item")
		const item = Option.getOrElse(
			Arr.findFirst(options.items, (candidate) => candidate === requested),
			() => options.items[0],
		)
		const data: LabData = search.get("data") === "worst" ? "worst" : "demo"
		const state: ShellLabState<Item> = { path: options.path, items: options.items, item, data }
		void import("../root/Root").then(({ startNativeLab }) => {
			startNativeLab(container, options.page(item, data).native, {
				route: typeof options.route === "function" ? options.route(item) : options.route,
				orgId: options.orgId,
				clerk: options.clerk ?? null,
				migrationStatus: options.migrationStatus?.(item),
				stateBar: options.stateBar === false ? undefined : (h) => StateBar(h, state),
			})
		})
	},
})
