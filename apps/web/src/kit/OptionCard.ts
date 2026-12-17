// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { ChoiceCard, choiceCheckClass } from "@maple/views/kit/ChoiceCard"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { PIXEL_GLYPHS } from "@maple/views/kit/icons.generated"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"

// Onboarding's option card (Effect UI), as `page/onboarding/option-card`: media, title, description
// and a drawn check over a hidden radio or checkbox, and the pixel glyph. Each is drawn at its end state.

/** The tick at its drawn (`pathLength` 1) or undrawn end state. */
const DrawnCheck = <M>(h: Html.H<M>, isChecked: boolean, className: string | false | undefined) =>
	h.span.attrs({ "aria-hidden": "true", class: choiceCheckClass(isChecked, true, className) }).children(
		h.svg.attrs({ viewBox: "0 0 24 24", class: "size-3", fill: "none" }).children(
			h.path.attrs({
				d: "M5.252 12.7 10.2 18.63 18.748 5.37",
				stroke: "currentColor",
				"stroke-width": "3",
				"stroke-linecap": "round",
				"stroke-linejoin": "round",
				pathLength: "1",
				"stroke-dashoffset": "0",
				"stroke-dasharray": isChecked ? "1 1" : "0 1",
				// The string Foldkit's `h.Style` writes, so the drawn check matches it byte for byte.
				style: `opacity: ${isChecked ? "1" : "0"}`,
			}),
		),
	)

export type OptionCardOptions<M> = Readonly<{
	type: "radio" | "checkbox"
	name?: string | undefined
	isChecked: boolean
	onChange: M
	isDisabled?: boolean | undefined
	/** The hidden input's `aria-label`. */
	label: string
	title: string
	description: string
	media: View.Content<M>
	/** `row`: media, text, check side by side. `stacked`: media and check above the text. */
	layout?: "row" | "stacked" | undefined
	/** Content pinned to the bottom of a `stacked` card. */
	footer?: View.Content<M> | undefined
}>

const rowBody = <M>(h: Html.H<M>, options: OptionCardOptions<M>, check: View.Content<M>) => [
	options.media,
	h.div
		.class("min-w-0 flex-1 pt-px")
		.children(
			Typography(h, { size: "sm", weight: "medium", className: "block" }).children(options.title),
			h.span
				.class("mt-1 block text-xs leading-relaxed text-muted-foreground")
				.children(options.description),
		),
	check,
]

const stackedBody = <M>(h: Html.H<M>, options: OptionCardOptions<M>, check: View.Content<M>) => [
	HStack(h, { align: "start", justify: "between" }).children(options.media, check),
	h.div
		.class("space-y-1")
		.children(
			Typography(h, { size: "base", weight: "semibold", className: "block tracking-tight" }).children(
				options.title,
			),
			Typography(h, { size: "sm", tone: "muted", className: "block" }).children(options.description),
		),
	options.footer !== undefined &&
		HStack(h, { align: "stretch", className: "mt-auto" }).children(options.footer),
]

/** A hidden native input behind a bordered card. */
export const OptionCard = <M>(h: Html.H<M>, options: OptionCardOptions<M>) => {
	const layout = options.layout ?? "row"
	const check = DrawnCheck(
		h,
		options.isChecked,
		cn(layout === "row" && "mt-0.5", !options.isChecked && options.type === "radio" && "opacity-0"),
	)
	return ChoiceCard(
		h,
		{
			type: options.type,
			name: options.name,
			isChecked: options.isChecked,
			isDisabled: options.isDisabled,
			label: options.label,
			onChange: options.onChange,
			className: layout === "row" ? "items-start gap-3 p-4" : "flex-col gap-5 p-5",
		},
		layout === "row" ? rowBody(h, options, check) : stackedBody(h, options, check),
	)
}

export type PixelGlyphName = keyof typeof PIXEL_GLYPHS

/** Segments top row first, left to right, so the reveal scans. */
const rasterOrder = (segments: ReadonlyArray<string>): ReadonlyArray<string> => {
	const origin = (d: string) => {
		const [x, y = 0] = Arr.map(Str.split(/[\s,]+/)(Str.trim(Str.slice(1)(d))), Number)
		return { x, y }
	}
	return [...segments].sort((a, b) => {
		const p = origin(a)
		const q = origin(b)
		return p.y !== q.y ? Num.subtract(p.y, q.y) : Num.subtract(p.x, q.x)
	})
}

const segmentPath = <M>(h: Html.H<M>, d: string, opacity?: string) =>
	h.path.attrs({
		d,
		stroke: "currentColor",
		"stroke-width": "2",
		"stroke-linecap": "square",
		// The string Foldkit's `h.Style` writes, so the glyph matches it byte for byte.
		style: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(opacity), (opacity) => `opacity: ${opacity}`),
		),
	})

/** An onboarding pixel glyph on its tile, drawn at its end state: primary when selected. */
export const PixelGlyph = <M>(h: Html.H<M>, name: PixelGlyphName, isSelected: boolean) => {
	const segments = rasterOrder(PIXEL_GLYPHS[name])
	return h.span
		.class(
			cn(
				"flex size-10 shrink-0 items-center justify-center rounded-lg",
				isSelected
					? "bg-primary-a2"
					: "bg-surface-sunken group-hover:bg-surface-strong group-active:bg-surface-strong",
			),
		)
		.children(
			h.svg
				.attrs({
					"aria-hidden": "true",
					viewBox: "0 0 24 24",
					width: "24",
					height: "24",
					fill: "none",
				})
				.children(
					h.g
						.class(
							isSelected
								? "text-primary-a4"
								: "text-muted-foreground group-hover:text-foreground",
						)
						.children(...Arr.map(segments, (d) => segmentPath(h, d))),
					h.g
						.class("text-primary")
						.children(...Arr.map(segments, (d) => segmentPath(h, d, isSelected ? "1" : "0"))),
				),
		)
}
