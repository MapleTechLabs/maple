// The framework-free part of `./log-row`: what Effect UI code takes from it.

/**
 * A compact, unwrapped, collapsed row's height: its 22px message lane, `py-[calc(--spacing(2)-1px)]`
 * (7px) above and below, and the 1px bottom border. A page that renders rows before the virtualizer
 * measures them places them with it.
 */
export const COMPACT_ROW_HEIGHT = 37
