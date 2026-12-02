// The framework-free part of `./crossfade`: what Effect UI code takes from it.

/**
 * `crossfade`: a few states stacked in one grid cell, the shown one faded in and the rest out, so
 * a swap never blinks or shifts the layout. Every layer stays mounted; hidden ones are aria-hidden.
 */

export const CROSSFADE_VARIANT = {
	/** A glyph: the hidden one shrinks back a little (spinner into a check). */
	glyph: {
		layer: "transition-[opacity,scale] duration-240 ease-out",
		hidden: "scale-[0.92] opacity-0",
	},
	/** Text: the hidden one blurs out; a layer's `hiddenClassName` picks the way it leaves. */
	text: {
		layer: "transition-[opacity,translate,filter] duration-300 ease-out",
		hidden: "opacity-0 blur-xs",
	},
} as const

export type CrossfadeOptions = Readonly<{
	variant: keyof typeof CROSSFADE_VARIANT
	as?: "span" | "div"
	className?: string
}>
