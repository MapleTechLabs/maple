// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr } from "effect"
import { styleText } from "./style-text"

// `RollingNumber` (Effect UI): a formatted number whose digits roll to their new value when it
// changes, as `../ui/rolling-number` draws it.

export type RollingNumberOptions = Readonly<{
	/** The formatted value ("1.2K", "185ms", "$12.50"); its digits roll, the rest is set as text. */
	text: string
	className?: string | undefined
}>

/** One digit cell and each row of its strip: a touch taller than the glyph so nothing clips. */
const CELL = "1.15em"
const DIGITS = Arr.range(0, 9)
const ROW_STYLE = styleText({ height: CELL, lineHeight: CELL })

/**
 * A digit as a 0-9 strip in a one-row window, moved to its value. Keyed from the right, so "44" to
 * "18" rolls both digits in place and "92ms" to "185ms" keeps the unit still.
 */
const DigitCell = <M>(h: Html.H<M>, digit: number, key: string) =>
	h.span
		.key(key)
		.attrs({
			"aria-hidden": "true",
			class: "relative inline-block overflow-hidden select-none",
			style: styleText({ height: CELL }),
		})
		.children(
			h.span
				.attrs({
					class: "flex flex-col transition-transform duration-500 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none",
					style: styleText({ transform: `translateY(-${Num.multiply(digit, 1.15)}em)` }),
				})
				.children(
					Arr.map(DIGITS, (value) =>
						h.span
							.attrs({ class: "block text-center", style: ROW_STYLE })
							.children(String(value)),
					),
				),
		)

export const RollingNumber = <M>(h: Html.H<M>, options: RollingNumberOptions) => {
	const chars = Arr.fromIterable(options.text)
	return h.span.class(cn("inline-flex items-start tabular-nums", options.className)).children(
		h.span.key("label").class("sr-only").children(options.text),
		Arr.map(chars, (char, index) => {
			const fromRight = Num.subtract(chars.length, index)
			const digit = Number.parseInt(char, 10)
			return Number.isNaN(digit)
				? h.span
						.key(`c${fromRight}${char}`)
						.attrs({
							"aria-hidden": "true",
							class: "whitespace-pre select-none",
							style: ROW_STYLE,
						})
						.children(char)
				: DigitCell(h, digit, `d${fromRight}`)
		}),
	)
}
