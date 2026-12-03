// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The frame every `/lab/kit/<group>` page shares (Effect UI). */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Eyebrow } from "@maple/views/kit/Eyebrow"

export const KitPage = <M>(
	h: Html.H<M>,
	options: Readonly<{ title: string; description: string }>,
	children: ReadonlyArray<View.Content<M>>,
) =>
	h.div
		.class("mx-auto flex max-w-5xl flex-col gap-10 p-8")
		.children(
			h.header
				.class("flex flex-col gap-1")
				.children(
					h.h1.class("font-semibold text-lg").children(options.title),
					h.p.class("text-muted-foreground text-sm").children(options.description),
				),
			...children,
		)

export const KitSection = <M>(h: Html.H<M>, title: string, children: ReadonlyArray<View.Content<M>>) =>
	h.section
		.key(title)
		.attrs({ "aria-label": title, class: "flex flex-col gap-3" })
		.children(Eyebrow(h, { variant: "label", as: "h2" }, [title]), ...children)

export const KitRow = <M>(
	h: Html.H<M>,
	label: string | undefined,
	children: ReadonlyArray<View.Content<M> | string>,
) =>
	h.div
		.class("flex flex-wrap items-center gap-3")
		.children(
			...(label === undefined
				? []
				: [h.span.class("w-36 shrink-0 font-mono text-muted-foreground text-xs").children(label)]),
			...children,
		)
