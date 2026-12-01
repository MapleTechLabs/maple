// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import {
	breadcrumbEllipsisIconStyles,
	breadcrumbEllipsisLabelStyles,
	breadcrumbItemStyles,
	breadcrumbLinkStyles,
	breadcrumbListStyles,
	breadcrumbPageStyles,
	breadcrumbSeparatorStyles,
} from "../ui/breadcrumb.styles"
import { Icon } from "./Icon"

// A breadcrumb trail (Effect UI): list, items, links, the current page, separators and an
// ellipsis, as `../ui/breadcrumb`. Each part returns its builder for children.

export const Breadcrumb = <M>(h: Html.H<M>, className?: string) =>
	h.nav.attrs({
		"aria-label": "breadcrumb",
		class: className === undefined || className === "" ? undefined : className,
		"data-slot": "breadcrumb",
	})

export const BreadcrumbList = <M>(h: Html.H<M>, className?: string) =>
	h.ol.attrs({ class: cn(breadcrumbListStyles, className), "data-slot": "breadcrumb-list" })

export const BreadcrumbItem = <M>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined; title?: string | undefined }> = {},
) =>
	h.li.attrs({
		class: cn(breadcrumbItemStyles, options.className),
		"data-slot": "breadcrumb-item",
		title: options.title,
	})

/** A breadcrumb that links to an earlier page. */
export const BreadcrumbLink = <M>(
	h: Html.H<M>,
	options: Readonly<{ className?: string | undefined; href: string }>,
) =>
	h.a.attrs({
		href: options.href,
		class: cn(breadcrumbLinkStyles, options.className),
		"data-slot": "breadcrumb-link",
	})

export const BreadcrumbPage = <M>(h: Html.H<M>, className?: string) =>
	h.span.attrs({
		"aria-current": "page",
		class: cn(breadcrumbPageStyles, className),
		"data-slot": "breadcrumb-page",
	})

export const BreadcrumbSeparator = <M>(h: Html.H<M>, className?: string) =>
	h.li
		.attrs({
			"aria-hidden": "true",
			class: cn(breadcrumbSeparatorStyles, className),
			"data-slot": "breadcrumb-separator",
			role: "presentation",
		})
		.children(Icon(h, "ChevronRightIcon"))

export const BreadcrumbEllipsis = <M>(h: Html.H<M>, className?: string) =>
	h.span
		.attrs({
			"aria-hidden": "true",
			class: className,
			"data-slot": "breadcrumb-ellipsis",
			role: "presentation",
		})
		.children(
			Icon(h, "DotsIcon", { className: breadcrumbEllipsisIconStyles }),
			h.span.class(breadcrumbEllipsisLabelStyles).children("More"),
		)
