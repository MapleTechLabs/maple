// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The two ways to open a page (Effect UI), as `page/status-pages/shared/open-page`: the public page and the dev preview. */
import type { StatusPageId } from "@maple/domain"
import type { Html } from "effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import type { MenuItemEntry } from "@maple/views/kit/MenuView"
import { type PublicPageLink, statusPageViewHref } from "./api"
import { Option } from "effect"

export const OPEN_PUBLIC_LABEL = "Open public page"
export const OPEN_PREVIEW_LABEL = "Open dev preview"

/** Menu values for the two open actions. */
export const OPEN_PUBLIC_VALUE = "open-public"
export const OPEN_PREVIEW_VALUE = "open-preview"

/** The accessible name: the visible label, plus the page where several cards share the label. */
const nameOf = (label: string, pageName: string | undefined) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(pageName), (pageName) => `${label} for ${pageName}`),
	)

/** The public page in a new tab; disabled, with the reason as its tooltip, while there is none. */
export const OpenPublicPageButton = <M>(h: Html.H<M>, link: PublicPageLink, pageName?: string) =>
	link._tag === "Open"
		? LinkButton(h, { size: "sm", variant: "outline", href: link.url }, [
				Icon(h, "ExternalLinkIcon"),
				OPEN_PUBLIC_LABEL,
			]).attrs({ target: "_blank", rel: "noopener", "aria-label": nameOf(OPEN_PUBLIC_LABEL, pageName) })
		: LockedControl(
				h,
				link.reason,
				Button(h, { size: "sm", variant: "outline", isDisabled: true }, [
					Icon(h, "ExternalLinkIcon"),
					OPEN_PUBLIC_LABEL,
				]).attrs({ "aria-label": nameOf(OPEN_PUBLIC_LABEL, pageName) }),
			)

/** The page inside Maple, for members: always available. */
export const OpenPreviewButton = <M>(h: Html.H<M>, pageId: StatusPageId, pageName?: string) =>
	LinkButton(h, { size: "sm", variant: "outline", href: statusPageViewHref(pageId) }, [
		Icon(h, "EyeIcon"),
		OPEN_PREVIEW_LABEL,
	]).attrs({ "aria-label": nameOf(OPEN_PREVIEW_LABEL, pageName) })

/** The same two actions as menu items. */
export const openMenuEntries = <M>(link: PublicPageLink): ReadonlyArray<MenuItemEntry<M>> => [
	{
		_tag: "Item",
		value: OPEN_PUBLIC_VALUE,
		label: OPEN_PUBLIC_LABEL,
		icon: "ExternalLinkIcon",
		...(link._tag === "Unavailable"
			? { isDisabled: true, tooltip: { content: [link.reason], side: "left" } }
			: undefined),
	},
	{ _tag: "Item", value: OPEN_PREVIEW_VALUE, label: OPEN_PREVIEW_LABEL, icon: "EyeIcon" },
]
