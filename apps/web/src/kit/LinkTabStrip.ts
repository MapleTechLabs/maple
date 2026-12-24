import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Array as Arr } from "effect"
import { underlineTabClass } from "./underline-tabs"

// A page's tabs as links (Effect UI), as `page/kit/underline-tabs`' `linkTabStrip`: each one a
// route, the current one underlined.

export type LinkTab<M> = Readonly<{
	key: string
	href: string
	label: string
	icon?: IconName | undefined
	/** A tally after the label (a number, or one already formatted); `error` tints it. */
	count?: number | string | undefined
	countTone?: "muted" | "error" | undefined
	/** Handles a plain click in place of the router; the href still serves new tabs. */
	onClick?: M | undefined
	/** The tab the page shows: underlined, its label and icon in the foreground colour. */
	isCurrent: boolean
	/** The link matches the URL (path and search): `aria-current` and the router's `active`. */
	isRouteActive: boolean
}>

/** A plain click is the page's; one with a modifier is left to the browser, which opens the href. */
const plainClick =
	<M>(message: M) =>
	(click: Html.PointerPayload): M | undefined =>
		click.meta || click.ctrl || click.shift || click.alt ? undefined : message

/** A tab's label, as wide as its medium weight in every state, so switching never shifts the strip. */
const TabLabel = <M>(h: Html.H<M>, label: string) =>
	h.span
		.class("inline-grid")
		.children(
			h.span.class("col-start-1 row-start-1").children(label),
			h.span
				.attrs({ "aria-hidden": "true", class: "invisible col-start-1 row-start-1 font-medium" })
				.children(label),
		)

/** An underline tab with custom children and caller-supplied activation semantics. */
export const UnderlineTabLink = <M>(
	h: Html.H<M>,
	options: Readonly<{ href: string; isCurrent: boolean; isLinkActive: boolean }>,
) =>
	h.a.attrs({
		href: options.href,
		class: cn(underlineTabClass(options.isCurrent), options.isLinkActive && "active"),
		"data-status": options.isLinkActive ? "active" : undefined,
	})

const TabLink = <M>(h: Html.H<M>, tab: LinkTab<M>, isDense: boolean) => {
	const link = h.a
		.key(tab.key)
		.attrs({
			"aria-current": tab.isRouteActive ? "page" : undefined,
			class: cn(
				underlineTabClass(tab.isCurrent),
				isDense ? "h-9 gap-1 px-2 first:pl-0.5 last:pr-0.5" : "h-9 gap-2 px-3 first:pl-0.5",
				tab.isCurrent ? "[&_svg]:text-foreground" : "[&_svg]:text-muted-foreground",
				tab.isRouteActive && "active",
			),
			"data-status": tab.isRouteActive ? "active" : undefined,
			href: tab.href,
		})
		.children(
			tab.icon !== undefined && Icon(h, tab.icon, { size: 14 }),
			TabLabel(h, tab.label),
			tab.count !== undefined &&
				h.span
					.class(
						cn(
							"text-xs font-normal tabular-nums",
							tab.countTone === "error" ? "text-severity-error" : "text-muted-foreground",
						),
					)
					.children(String(tab.count)),
		)
	return tab.onClick === undefined
		? link
		: link.on("click", plainClick(tab.onClick), { preventDefault: true })
}

export const LinkTabStrip = <M>(
	h: Html.H<M>,
	label: string,
	tabs: ReadonlyArray<LinkTab<M>>,
	options: Readonly<{ className?: string | undefined; isDense?: boolean | undefined }> = {},
) =>
	h.nav
		.attrs({
			"aria-label": label,
			class: cn(
				"flex items-center gap-6 scroll-fade-x overflow-x-auto overflow-y-hidden",
				"px-0",
				"gap-0 border-b border-border",
				options.className,
			),
		})
		.children(...Arr.map(tabs, (tab) => TabLink(h, tab, options.isDense === true)))

/** One route link of an `underlineTabStrip`: the tab the page shows, and whether the URL holds its search. */
export type UnderlineTab<M> = Readonly<{
	key: string
	href: string
	label: string
	isCurrent: boolean
	/** The link matches the URL: the router's `active` and `data-status`. */
	isLinkActive: boolean
	/** Handles a plain click in place of the router; the href still serves new tabs. */
	onClick: M
}>

/**
 * A page's tabs as a bled, ruled `<nav>` of route links (Effect UI), as `page/kit/underline-tabs`'
 * `underlineTabStrip` with `navigation`: the current tab `aria-current="page"`.
 */
export const UnderlineTabNav = <M>(h: Html.H<M>, label: string, tabs: ReadonlyArray<UnderlineTab<M>>) =>
	h.nav
		.attrs({
			"aria-label": label,
			class: cn(
				"flex items-center gap-6 scroll-fade-x overflow-x-auto overflow-y-hidden",
				"border-b",
				"-mx-4 -mb-4 px-4",
			),
		})
		.children(
			Arr.map(tabs, (tab) =>
				UnderlineTabLink(h, tab)
					.key(tab.key)
					.attr("aria-current", tab.isCurrent ? "page" : undefined)
					.on("click", plainClick(tab.onClick), { preventDefault: true })
					.children(TabLabel(h, tab.label)),
			),
		)

/** A tab's label kept as wide as its medium weight, as `page/kit/underline-tabs`' `underlineTabLabel`. */
export const UnderlineTabLabel = TabLabel

/**
 * A tablist of underlined tabs whose items the caller draws, as `page/kit/underline-tabs`'
 * `underlineTabStrip` with its default divider and bleed.
 */
export const UnderlineTabStrip = <M>(h: Html.H<M>, label: string) =>
	h.div.attrs({
		role: "tablist",
		"aria-label": label,
		class: "flex items-center gap-6 scroll-fade-x overflow-x-auto overflow-y-hidden border-b -mx-4 -mb-4 px-4",
	})
