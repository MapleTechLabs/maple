import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { PageDescription, PageTitle } from "@maple/views/kit/PageLayout"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"

// A detail page's title block and its loading skeleton (Effect UI), as `page/kit/detail-header`.
// The page passes the result as `DashboardPage`'s `titleContent`.

type Segment<M> = View.Content<M> | string

/** The kind segments joined by a quiet dot; `null` when none is left. */
export const DetailEyebrow = <M>(h: Html.H<M>, segments: ReadonlyArray<Segment<M> | null>) => {
	const shown = Arr.filter(segments, (segment): segment is Segment<M> => segment !== null && segment !== "")
	return shown.length === 0
		? null
		: Eyebrow(
				h,
				{ as: "div", className: cn("flex flex-wrap items-center gap-x-2 gap-y-1") },
				Arr.flatMap(shown, (segment, index): ReadonlyArray<Segment<M>> => [
					...(index > 0
						? [
								h.span
									.attrs({ "aria-hidden": "true", class: "text-foreground-faint" })
									.children("·"),
							]
						: []),
					h.span.class("truncate").children(segment),
				]),
			)
}

export type DetailTitleOptions<M> = Readonly<{
	/** The small label above the title naming the kind of thing ("Pod", "Alert rule"). */
	kind?: ReadonlyArray<Segment<M> | null> | undefined
	title: ReadonlyArray<Segment<M>>
	/** The truncating title's tooltip (`titleText`, or the title when it is a string). */
	titleText?: string | undefined
	/** Before the title, outside its truncation: a status dot, an avatar, a provider mark. */
	leading?: View.Content<M> | undefined
	/** Beside the title: a status badge or two. */
	adornment?: View.Content<M> | ReadonlyArray<View.Content<M>> | undefined
	/** Beside the heading, outside it: a count or a connection chip that is not the item's state. */
	trailing?: View.Content<M> | ReadonlyArray<View.Content<M>> | undefined
	/** One line of prose under the title. */
	description?: ReadonlyArray<Segment<M>> | undefined
	/** Badges and chips under the title. */
	meta?: ReadonlyArray<Segment<M>> | undefined
	/** A title that is machine text: a host, a pod, a trace id. */
	mono?: boolean | undefined
	/** An unnamed item's stand-in name, in muted ink. */
	placeholder?: boolean | undefined
	/** A title that renames on click: `titleAttributes`, `onTitleClick` and `onTitleKey` carry it. */
	renamable?: boolean | undefined
	/** Attributes on the heading itself (`role`, `tabindex`, `aria-disabled`). */
	titleAttributes?: Readonly<Record<string, string | undefined>> | undefined
	onTitleClick?: M | undefined
	/** A key on the heading; a message cancels the key's default. */
	onTitleKey?: ((key: string) => M | undefined) | undefined
}>

const isList = <M>(
	value: View.Content<M> | ReadonlyArray<View.Content<M>>,
): value is ReadonlyArray<View.Content<M>> => Arr.isArray(value)

const list = <M>(value: View.Content<M> | ReadonlyArray<View.Content<M>> | undefined) =>
	value === undefined ? [] : isList(value) ? value : [value]

/** The heading with its own attributes and handlers, when the caller gave any. */
const Heading = <M>(
	h: Html.H<M>,
	options: DetailTitleOptions<M>,
	tooltip: string | undefined,
	hasAdornments: boolean,
) => {
	const title = PageTitle(h, {
		title: tooltip,
		mono: options.mono,
		placeholder: options.placeholder,
		renamable: options.renamable,
		// Phones have no hover for the tooltip, so the title wraps there instead.
		className: cn("min-w-0 max-sm:whitespace-normal", hasAdornments && "flex items-center gap-2.5"),
	}).attrs(options.titleAttributes ?? {})
	const { onTitleClick, onTitleKey } = options
	const clicked = onTitleClick === undefined ? title : title.on("click", onTitleClick)
	return onTitleKey === undefined
		? clicked
		: clicked.on("keydown", ({ key }) => onTitleKey(key), { preventDefault: true })
}

/** A title with chips beside it: the title keeps its line, and chips it has no room for drop below. */
export const TitleRow = <M>(
	h: Html.H<M>,
	title: View.Content<M>,
	beside: View.Content<M> | ReadonlyArray<View.Content<M>>,
) =>
	h.div
		.class("flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1.5")
		.children(
			title,
			h.div.class("flex min-w-0 max-w-full flex-wrap items-center gap-1.5").children(list(beside)),
		)

/** A detail page's header: the kind above, the title with its leading mark and badges, then meta. */
export const DetailTitle = <M>(h: Html.H<M>, options: DetailTitleOptions<M>) => {
	const eyebrow = options.kind === undefined ? null : DetailEyebrow(h, options.kind)
	const first = options.title[0]
	const tooltip =
		options.titleText ?? (options.title.length === 1 && typeof first === "string" ? first : undefined)
	const adornments = list(options.adornment)
	const trailing = list(options.trailing)
	// Badges stay inside the heading so its accessible name carries the state.
	const title = Heading(h, options, tooltip, adornments.length > 0).children(
		adornments.length === 0
			? options.title
			: [
					h.span.class("truncate max-sm:whitespace-normal").children(options.title),
					HStack(h, { gap: "1.5", className: "shrink-0" }).children(adornments),
				],
	)
	const lead =
		options.leading === undefined
			? title
			: HStack(h, { gap: "2.5", align: "center", shrink: true }).children(options.leading, title)
	const { description, meta } = options
	return h.div
		.class("min-w-0 space-y-2.5")
		.children(
			eyebrow,
			trailing.length === 0 ? lead : TitleRow(h, lead, trailing),
			description !== undefined &&
				description.length > 0 &&
				PageDescription(h, "max-w-2xl text-sm").children(description),
			meta !== undefined &&
				meta.length > 0 &&
				h.div.class("flex flex-wrap items-center gap-2").children(meta),
		)
}

export const DetailTitleSkeleton = <M>(h: Html.H<M>, hasMeta = true) =>
	h.div
		.attrs({ class: "min-w-0 space-y-2.5", "aria-busy": "true" })
		.children(
			Skeleton(h, { className: "h-3 w-32" }),
			Skeleton(h, { className: "h-7 w-3/4" }),
			hasMeta && Skeleton(h, { className: "h-5 w-48" }),
		)

/** The header's action row: buttons and menus, centred, a small gap apart. */
export const DetailActions = <M>(h: Html.H<M>) => h.div.class("flex flex-wrap items-center gap-2")
