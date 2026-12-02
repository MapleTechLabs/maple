// The framework-free part of `./pressable`: what Effect UI code takes from it.

// `Pressable`: a click target that draws its own look (a timeline lane, a chart bar, a colour
// swatch, a bespoke row). The kit owns the element, its type, focus ring, disabled state and
// `aria-pressed`; `className` owns the look. Use `button`, `iconButton`, `textLink`, `cardButton`
// or a clickable `listRow` first: this is for what none of them draws.

/** The click target's own classes: pointer, focus ring and disabled look. */
export const PRESSABLE_BASE =
	"cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64"
