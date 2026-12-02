import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { navRailRowClass } from "./nav-rail-row.helpers"
export { navRailRowClass } from "./nav-rail-row.helpers"

export type NavRailRowOptions<M> = Readonly<
	{ isActive: boolean; attributes?: ReadonlyArray<Attribute<M>> } & (
		| { href: string; onClick?: never }
		| { onClick: M; href?: never }
	)
>

export const navRailRow = <M>(
	h: HtmlBuilder<M>,
	options: NavRailRowOptions<M>,
	children: ReadonlyArray<Html | string>,
): Html => {
	const extra = options.attributes ?? []
	if (options.href !== undefined)
		return h.a(
			[
				...extra,
				h.Href(options.href),
				// TanStack's active `<Link>`: `aria-current`, the `active` class and `data-status`.
				...(options.isActive
					? [
							h.AriaCurrent("page"),
							h.Class(`${navRailRowClass(true)} active`),
							h.DataAttribute("status", "active"),
						]
					: [h.Class(navRailRowClass(false))]),
			],
			children,
		)
	return h.button(
		[...extra, h.Class(navRailRowClass(options.isActive)), h.Type("button"), h.OnClick(options.onClick)],
		children,
	)
}
