// The framework-free part of `./virtualize`: what Effect UI code takes from it.

/**
 * The stream's scroller carries its virtualizer inputs as attributes, so the Mount sees every
 * change the view makes (row count, wrap, density) without being re-mounted.
 */
export const STREAM_ATTRIBUTE = "log-stream"
export const COUNT_ATTRIBUTE = "log-stream-count"
export const LAYOUT_ATTRIBUTE = "log-stream-layout"
