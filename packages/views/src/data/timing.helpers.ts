import { Duration } from "effect"

// The framework-free part of `./timing`: what Effect UI code takes from it.

// The page timings every page shares, and the Commands built on them, so a page names its
// Command and its result Message and nothing else.

/** `PageRefreshProvider`: how long Reload shows its pending spinner. */
export const RELOAD_SPIN = Duration.millis(600)

/** `ToolbarSearch`'s debounce: a keystroke settles into a search after this long. */
export const SEARCH_DEBOUNCE = Duration.millis(300)
