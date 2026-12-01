import { cn } from "@maple/ui/lib/utils"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { pageDescription, pageTitle } from "@maple/views/ui/page-layout"
import { hstack } from "@maple/views/ui/stack"
import { skeleton } from "@maple/views/ui/skeleton"
import { Array as Arr } from "effect"

// A detail page's title block and its loading skeleton. The page passes the result as
// `dashboardPage`'s `titleContent`, its actions as `actions`.

type Children = ReadonlyArray<Html | string>

/** The kind segments joined by a quiet dot. */
export const detailEyebrow = <M>(
	h: HtmlBuilder<M>,
	segments: ReadonlyArray<Html | string | null>,
	className?: string,
): Html | null => {
	const shown = Arr.filter(
		segments,
		(segment): segment is Html | string => segment !== null && segment !== "",
	)
	return shown.length === 0
		? null
		: eyebrow(
				h,
				{ as: "div", className: cn("flex flex-wrap items-center gap-x-2 gap-y-1", className) },
				Arr.flatMap(shown, (segment, index) => [
					...(index > 0
						? [h.span([h.AriaHidden(true), h.Class("text-foreground-faint")], ["·"])]
						: []),
					h.span([h.Class("truncate")], [segment]),
				]),
			)
}

export type DetailTitleOptions<M = never> = Readonly<{
	/** The small label above the title naming the kind of thing ("Pod", "Alert rule"). */
	kind?: ReadonlyArray<Html | string | null> | undefined
	title: Children
	/** The truncating title's tooltip (`titleText`, or the title when it is a string). */
	titleText?: string | undefined
	/** Before the title, outside its truncation: a status dot, an avatar, a provider mark. */
	leading?: Html | undefined
	/** Beside the title: a status badge or two. */
	adornment?: Html | ReadonlyArray<Html> | undefined
	/** Beside the heading, outside it: a count or a connection chip that is not the item's state. */
	trailing?: Html | ReadonlyArray<Html> | undefined
	/** One line of prose under the title. */
	description?: Children | undefined
	/** Badges and chips under the title. */
	meta?: Children | undefined
	/** A title that is machine text: a host, a pod, a trace id. */
	mono?: boolean | undefined
	/** An unnamed item's stand-in name, in muted ink. */
	placeholder?: boolean | undefined
	/** A title that renames on click; `titleAttributes` carries the click. */
	renamable?: boolean | undefined
	titleAttributes?: ReadonlyArray<Attribute<M>> | undefined
}>

const isHtmlList = (value: Html | ReadonlyArray<Html>): value is ReadonlyArray<Html> => Arr.isArray(value)

const htmlList = (value: Html | ReadonlyArray<Html> | undefined): ReadonlyArray<Html> =>
	value === undefined ? [] : isHtmlList(value) ? value : [value]

/** A detail page's header: the kind above, the title with its leading mark and badges, then meta. */
export const detailTitle = <M>(h: HtmlBuilder<M>, options: DetailTitleOptions<M>): Html => {
	const eyebrowNode = options.kind === undefined ? null : detailEyebrow(h, options.kind)
	const tooltip =
		options.titleText ??
		(options.title.length === 1 && typeof options.title[0] === "string" ? options.title[0] : undefined)
	const adornments = htmlList(options.adornment)
	const trailing = htmlList(options.trailing)
	const title = pageTitle(
		h,
		{
			title: tooltip,
			mono: options.mono,
			placeholder: options.placeholder,
			renamable: options.renamable,
			attributes: options.titleAttributes,
			// Phones have no hover for the tooltip, so the title wraps there instead.
			className: cn(
				"min-w-0 max-sm:whitespace-normal",
				adornments.length > 0 && "flex items-center gap-2.5",
			),
		},
		// Badges stay inside the heading so its accessible name carries the state.
		adornments.length === 0
			? options.title
			: [
					h.span([h.Class("truncate max-sm:whitespace-normal")], options.title),
					hstack(h, { gap: "1.5", className: "shrink-0" }, adornments),
				],
	)
	const description = options.description
	return h.div(
		[h.Class("min-w-0 space-y-2.5")],
		[
			...(eyebrowNode === null ? [] : [eyebrowNode]),
			options.leading === undefined && trailing.length === 0
				? title
				: hstack(h, { gap: "2.5", align: "center", shrink: true }, [
						...(options.leading === undefined ? [] : [options.leading]),
						title,
						...trailing,
					]),
			...(description === undefined || description.length === 0
				? []
				: [pageDescription(h, description, "max-w-2xl text-sm")]),
			...(options.meta === undefined || options.meta.length === 0
				? []
				: [h.div([h.Class("flex flex-wrap items-center gap-2")], options.meta)]),
		],
	)
}

export const detailTitleSkeleton = <M>(h: HtmlBuilder<M>, hasMeta = true): Html =>
	h.div(
		[h.Class("min-w-0 space-y-2.5"), h.AriaBusy(true)],
		[skeleton(h, "h-3 w-32"), skeleton(h, "h-7 w-3/4"), ...(hasMeta ? [skeleton(h, "h-5 w-48")] : [])],
	)

export const detailActions = <M>(h: HtmlBuilder<M>, children: Children): Html =>
	h.div([h.Class("flex items-center gap-2")], children)
