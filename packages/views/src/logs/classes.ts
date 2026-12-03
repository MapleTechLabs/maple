// The log views' own looks, shared by the Foldkit views and their Effect UI ports while both exist.

/** The search help's explanatory lines. */
export const SEARCH_HELP_NOTE_CLASS = "mt-1 text-2xs text-muted-foreground leading-relaxed"

/**
 * A log's own page: attributes beside the trace, context and raw panels. Below `lg` one column that
 * may shrink (`grid-cols-1` is `minmax(0, 1fr)`): an implicit `auto` column grows to the widest
 * panel's content, so a long span name pushed every panel past the screen.
 */
export const LOG_PAGE_GRID_CLASS = "grid grid-cols-1 gap-3 lg:grid-cols-[1fr_minmax(360px,440px)]"

/** Inline text that copies itself. */
export const COPYABLE_CLASS = "-mx-0.5 cursor-pointer rounded-sm px-0.5 text-left"

/** The sheet's tab panel: fills the sheet under the tab strip. */
export const SHEET_TAB_PANEL_CLASS = "flex-1 min-h-0 mt-0"
