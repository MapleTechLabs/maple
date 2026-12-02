// The framework-free part of `./sheet`: what Effect UI code takes from it.

// SIDE PANEL SHEET

/**
 * How wide a side panel is, by what it holds: `compact` (28rem) a short form of a few fields,
 * `form` (42rem) a full create or edit form, `wide` (48rem) reading content.
 */
export type SidePanelSize = "compact" | "form" | "wide"
