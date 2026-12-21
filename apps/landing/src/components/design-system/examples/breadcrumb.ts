import {
	Breadcrumb,
	BreadcrumbList,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbPage,
	BreadcrumbEllipsis,
	BreadcrumbSeparator,
} from "@maple/views/kit/Breadcrumb"
import { Icon } from "@maple/views/kit/Icon"
import { choice, type Example } from "../model"

export const controls = { Separator: ["chevron", "arrow"], Path: ["full", "collapsed"] } as const

export const example: Example = (h, model) =>
	Breadcrumb(h)
		.attr("aria-label", "Example breadcrumb")
		.children(
			BreadcrumbList(h, "max-sm:gap-1").children(
				BreadcrumbItem(h).children(
					BreadcrumbLink(h, { href: "/design-system/" }).children(
						Icon(h, "HouseIcon", { className: "size-4 sm:hidden" }),
						h.span.class("max-sm:sr-only").children("Design system"),
					),
				),
				BreadcrumbSeparator(
					h,
					undefined,
					choice(model, controls, "Separator") === "arrow" ? "ArrowRightIcon" : "ChevronRightIcon",
				),
				BreadcrumbItem(h).children(
					choice(model, controls, "Path") === "collapsed"
						? BreadcrumbEllipsis(h)
						: BreadcrumbLink(h, { href: "/design-system/#components" }).children("Components"),
				),
				BreadcrumbSeparator(
					h,
					undefined,
					choice(model, controls, "Separator") === "arrow" ? "ArrowRightIcon" : "ChevronRightIcon",
				),
				BreadcrumbItem(h).children(BreadcrumbPage(h).children("Breadcrumb")),
			),
		)
