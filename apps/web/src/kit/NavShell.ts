// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { NavRailButton, NavRailRow } from "@maple/views/kit/NavRailRow"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Array as Arr } from "effect"
import type { IconName } from "@maple/views/kit/icons.generated"

// A page's own nav rail of titled sections (Effect UI): tabs are buttons, links go to sibling pages
// or search-param sections.

/** A row's trailing count; `error` for one that needs attention (open incidents). */
export type NavShellCount = Readonly<{ value: number; tone?: "muted" | "error" }>

type NavShellRowBase = Readonly<{ label: string; icon: IconName; count?: NavShellCount }>

export type NavShellRow<Id extends string> =
	| (NavShellRowBase & Readonly<{ kind: "tab"; id: Id }>)
	| (NavShellRowBase & Readonly<{ kind: "link"; id: string; href: string }>)

export type NavShellSection<Id extends string> = Readonly<{
	id: string
	title: string
	items: ReadonlyArray<NavShellRow<Id>>
}>

type RowBase = NavShellSection<string>["items"][number]

const rowChildren = <M>(h: Html.H<M>, row: RowBase) => [
	Icon(h, row.icon, { size: 16, className: "shrink-0" }),
	Typography(h, { truncate: true, className: "flex-1" }).children(row.label),
	row.count !== undefined &&
		Typography(h, {
			size: "xs",
			numeric: true,
			tone: row.count.tone ?? "muted",
			className: "shrink-0",
		}).children(String(row.count.value)),
]

export const NavShell = <M, Id extends string>(
	h: Html.H<M>,
	sections: ReadonlyArray<NavShellSection<Id>>,
	active: string,
	onSelectTab: (tab: Id) => M,
	ariaLabel?: string,
) =>
	h.nav.attrs({ class: vstackClass({ gap: "5" }), "aria-label": ariaLabel }).children(
		Arr.map(sections, (section) =>
			VStack(h, { gap: "1" })
				.key(section.id)
				.children(
					Eyebrow(h, { as: "div", className: "flex h-6 items-center px-2" }, [section.title]),
					VStack(h, { gap: "0.5" }).children(
						Arr.map(section.items, (row) => {
							const isActive = row.id === active
							return row.kind === "link"
								? NavRailRow(h, { isActive, href: row.href })
										.key(row.id)
										.children(rowChildren(h, row))
								: NavRailButton(h, { isActive })
										.key(row.id)
										.on("click", onSelectTab(row.id))
										.children(rowChildren(h, row))
						}),
					),
				),
		),
	)
