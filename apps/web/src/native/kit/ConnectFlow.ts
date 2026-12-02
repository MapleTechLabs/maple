// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Crossfade } from "@maple/views/kit/Crossfade"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"
import { eyebrowVariants } from "@maple/views/ui/eyebrow.helpers"
import { Array as Arr } from "effect"
import type { RailItem, StatusTone } from "../../page/kit/connect-flow"

// The parts every source's connect flow is built from (Effect UI), as `page/kit/connect-flow`: the
// step card, its status row and the rail beside it. Go live's checklist is `LiveChecklist`.

export type { RailItem, StatusTone } from "../../page/kit/connect-flow"
export { CHANGE_LATER_NOTE, connectionTabItem } from "../../page/kit/connect-flow"

type Children<M, R = never> = ReadonlyArray<View.Content<M, R> | string | null | false>

/** The step's two columns: the step itself, and the rail of what Maple reads beside it. */
export const FlowColumns = <M, R = never>(
	h: Html.H<M>,
	main: Children<M, R>,
	rail: View.Content<M, R> | null,
) =>
	h.div
		.class("grid grid-cols-1 items-start gap-6 @4xl/page:grid-cols-[minmax(0,1fr)_17.5rem]")
		.children(h.div.class("flex min-w-0 flex-col gap-4").children(main), rail)

export type StepCardOptions = Readonly<{
	icon?: IconName
	title: string
	/** A quiet note at the header's end: "encrypted at rest", "read-only". */
	note?: string
}>

/** The step's one card: a titled body. */
export const StepCard = <M, R = never>(h: Html.H<M>, options: StepCardOptions, children: Children<M, R>) =>
	h.section
		.class("flex flex-col gap-5 rounded-md border border-border bg-card p-5")
		.children(
			h.header
				.class("flex flex-wrap items-center justify-between gap-2")
				.children(
					h.h2
						.class("inline-flex items-center gap-2.5 text-sm font-medium")
						.children(
							options.icon !== undefined && Icon(h, options.icon, { size: 16 }),
							options.title,
						),
					options.note !== undefined &&
						h.span
							.class("inline-flex items-center gap-1.5 text-xs text-muted-foreground")
							.children(Icon(h, "ShieldCheckIcon", { size: 12 }), options.note),
				),
			...children,
		)

export type ChoiceTileOptions<M> = Readonly<{
	title: string
	description: string
	/** "Recommended", "Broader". */
	tag?: string | undefined
	isSelected?: boolean | undefined
	onSelect?: M | undefined
}>

const ChoiceTile = <M>(h: Html.H<M>, tile: ChoiceTileOptions<M>) => {
	const body = [
		h.span
			.class("flex items-center justify-between gap-2")
			.children(
				h.span.class("text-sm font-medium").children(tile.title),
				tile.tag !== undefined &&
					h.span.class(cn(eyebrowVariants({ variant: "mono" }), "text-primary")).children(tile.tag),
			),
		h.span.class("text-xs text-muted-foreground").children(tile.description),
	]
	const className = cn(
		"flex flex-col gap-1.5 rounded-md border p-3.5 text-left",
		tile.isSelected === true ? "border-primary bg-primary-a1" : "border-border",
	)
	return tile.onSelect === undefined
		? h.div.class(className).children(body)
		: h.button
				.attrs({
					type: "button",
					class: cn(className, "hover:border-border-strong active:border-border-strong"),
					"aria-pressed": tile.isSelected === true ? "true" : "false",
				})
				.on("click", tile.onSelect)
				.children(body)
}

/** Two or three side by side: which kind of token, which way to run a template. */
export const ChoiceTiles = <M>(h: Html.H<M>, tiles: ReadonlyArray<ChoiceTileOptions<M>>) =>
	h.div
		.class("grid grid-cols-1 gap-3 @2xl/page:grid-cols-2")
		.children(Arr.map(tiles, (tile) => ChoiceTile(h, tile)))

const STATUS_ICON = {
	idle: { name: "ClockIcon", className: "text-muted-foreground" },
	ok: { name: "CircleCheckIcon", className: "text-severity-info" },
	error: { name: "CircleWarningIcon", className: "text-severity-error" },
} satisfies Record<Exclude<StatusTone, "working">, { name: IconName; className: string }>

// "Waiting" turning into "found" cross-fades the spinner into the result glyph instead of swapping it.
const StatusGlyph = <M>(h: Html.H<M>, tone: StatusTone) => {
	const result = tone === "working" ? STATUS_ICON.ok : STATUS_ICON[tone]
	return Crossfade(h, { variant: "glyph", className: "size-3.5" }, [
		{ isShown: tone === "working", children: [Spinner(h, "text-primary", 14)] },
		{
			isShown: tone !== "working",
			children: [Icon(h, result.name, { size: 14, className: result.className })],
		},
	])
}

export type StatusRowOptions<M> = Readonly<{
	tone: StatusTone
	text: string
	/** At the row's end: "3s", "just now". */
	meta?: View.Content<M> | string
}>

/**
 * Under the step card: what Maple is waiting for, or what it found. It completes the step on its
 * own, so no step has a separate Test button. `children` sit under the text (found resources, a retry).
 */
export const StatusRow = <M>(h: Html.H<M>, options: StatusRowOptions<M>, children: Children<M> = []) =>
	h.div
		.attrs({
			class: cn(
				"flex items-start gap-3 rounded-md border bg-card p-4",
				options.tone === "error" ? "border-severity-error-a4" : "border-border",
			),
			role: "status",
			"aria-live": "polite",
		})
		.children(
			h.span.class("mt-0.5 shrink-0").children(StatusGlyph(h, options.tone)),
			h.div
				.class("flex min-w-0 flex-1 flex-col gap-2")
				.children(h.p.class("text-sm [overflow-wrap:anywhere]").children(options.text), ...children),
			options.meta !== undefined &&
				h.span.class("shrink-0 text-xs text-muted-foreground tabular-nums").children(options.meta),
		)

/** Small labelled chips under a status row: the projects, zones or targets it found. */
export const FoundChips = <M>(
	h: Html.H<M>,
	chips: ReadonlyArray<Readonly<{ label: string; detail?: string }>>,
) =>
	h.ul
		.class("flex flex-wrap gap-1.5")
		.children(
			Arr.map(chips, (chip) =>
				h.li
					.class(
						"rounded-sm border border-border-subtle bg-surface-sunken px-1.5 py-0.5 font-mono text-2xs",
					)
					.children(
						chip.label,
						chip.detail !== undefined &&
							h.span.class("text-muted-foreground").children(" ", chip.detail),
					),
			),
		)

export type RailOptions = Readonly<{
	/** "What Maple reads", "Where it shows up". */
	eyebrow: string
	items: ReadonlyArray<RailItem>
	/** Read-only, and how to revoke. */
	trust?: string
	/** "Takes about 1 minute". */
	timeNote?: string
	docs?: Readonly<{ label: string; href: string }> | null
}>

const RailEntry = <M>(h: Html.H<M>, item: RailItem) =>
	h.li
		.class("flex gap-2.5")
		.children(
			Icon(h, item.icon, { size: 14, className: "mt-0.5 shrink-0 text-muted-foreground" }),
			h.div
				.class("flex flex-col gap-0.5")
				.children(
					h.span.class("text-sm").children(item.title),
					h.span.class("text-xs text-muted-foreground").children(item.detail),
				),
		)

/** Beside the step: what Maple reads, how to revoke it, and how long it takes. */
export const FlowRail = <M>(h: Html.H<M>, options: RailOptions) =>
	h.aside.class("flex flex-col gap-3").children(
		h.div.class("flex flex-col gap-4 rounded-md border border-border bg-card p-4").children(
			Eyebrow(h, { variant: "label" }, [options.eyebrow]),
			h.ul
				.class("flex flex-col gap-3.5")
				.children(Arr.map(options.items, (item) => RailEntry(h, item))),
			options.trust !== undefined &&
				h.p
					.class("flex gap-2.5 border-t border-border pt-3.5 text-xs text-muted-foreground")
					.children(
						Icon(h, "ShieldCheckIcon", {
							size: 14,
							className: "mt-px shrink-0 text-severity-info",
						}),
						options.trust,
					),
		),
		(options.timeNote !== undefined || options.docs != null) &&
			h.div
				.class("flex items-center justify-between gap-2 px-1 text-xs text-muted-foreground")
				.children(
					h.span.children(options.timeNote ?? ""),
					options.docs != null &&
						h.a
							.attrs({
								href: options.docs.href,
								target: "_blank",
								rel: "noreferrer",
								class: "text-foreground hover:underline active:underline",
							})
							.children(options.docs.label),
				),
	)
