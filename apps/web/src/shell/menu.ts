// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import type { Align, Side } from "@maple/views/kit/anchor"
import { Schema, String as Str } from "effect"

/** The shell's dropdown menus; a collapsed-rail section menu is keyed by its section title. */
export const Menu = UiSchema.TaggedEnum({
	Org: {},
	User: {},
	Support: {},
	NavSection: { title: Schema.String },
})
export type Menu = typeof Menu.Type

/** Trigger element id: the popup anchors to it and focus returns to it on Escape. */
export const triggerIdOf = (menu: Menu): string =>
	Menu.match(menu, {
		Org: () => "shell-org-switcher",
		User: () => "shell-user-menu",
		Support: () => "shell-support-menu",
		NavSection: ({ title }) => `shell-nav-${Str.replaceAll(/[^a-z0-9]+/g, "-")(Str.toLowerCase(title))}`,
	})

export const popupIdOf = (menu: Menu): string => `${triggerIdOf(menu)}-popup`

/** Each menu's popup placement. */
export const placementOf = (
	menu: Menu,
): Readonly<{ side: Side; align: Align; sideOffset: number; className: string | undefined }> =>
	Menu.match(menu, {
		Org: () => ({ side: "right", align: "start", sideOffset: 4, className: "min-w-56" }) as const,
		User: () => ({ side: "top", align: "start", sideOffset: 4, className: "min-w-56" }) as const,
		Support: () => ({ side: "top", align: "end", sideOffset: 4, className: undefined }) as const,
		NavSection: () => ({ side: "right", align: "start", sideOffset: 4, className: "min-w-44" }) as const,
	})

export const isSameMenu = (a: Menu, b: Menu): boolean => triggerIdOf(a) === triggerIdOf(b)

/** Keys the open menu handles, so the view can prevent their default scrolling. */
export const isMenuKey = (key: string): boolean =>
	key === "Escape" || key === "ArrowDown" || key === "ArrowUp"
