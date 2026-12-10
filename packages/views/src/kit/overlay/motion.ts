// One motion recipe per overlay kind, keyed on Base UI's `data-starting-style` / `data-ending-style`.
// Entry decelerates, exit is faster than entry, and reduced motion keeps the fade but drops scale and slide.

const ANCHORED_STATES =
	"origin-(--transform-origin) duration-150 ease-out data-starting-style:scale-96 data-starting-style:opacity-0 data-ending-style:scale-96 data-ending-style:opacity-0 data-ending-style:duration-100 motion-reduce:data-starting-style:scale-100 motion-reduce:data-ending-style:scale-100"

/** An anchored popup (menu, select, combobox, autocomplete, hover card): scale 0.96 and fade from its anchor. */
export const anchoredPopupMotion = `transition-[scale,opacity] ${ANCHORED_STATES}`

/** `anchoredPopupMotion` for a popup that also animates its size between views (popover). */
export const anchoredPopupResizeMotion = `transition-[width,height,scale,opacity] ${ANCHORED_STATES}`

/** A tooltip: the anchored recipe at 100ms both ways, instant when Base UI marks it `data-instant`. */
export const tooltipPopupMotion =
	"origin-(--transform-origin) transition-[width,height,scale,opacity] duration-100 ease-out data-starting-style:scale-96 data-starting-style:opacity-0 data-ending-style:scale-96 data-ending-style:opacity-0 data-instant:duration-0 motion-reduce:data-starting-style:scale-100 motion-reduce:data-ending-style:scale-100"

/** The scrim behind a dialog or sheet. */
export const scrimMotion =
	"transition-opacity duration-200 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-150"

/** A centred dialog: fade and a slight scale (a slide up on a phone bottom stick), exit faster. */
export const dialogPopupMotion =
	"transition-[scale,opacity,translate] duration-200 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-150 sm:data-starting-style:scale-98 sm:data-ending-style:scale-98 sm:motion-reduce:data-starting-style:scale-100 sm:motion-reduce:data-ending-style:scale-100 motion-reduce:max-sm:data-starting-style:translate-y-0 motion-reduce:max-sm:data-ending-style:translate-y-0"

/** A sheet sliding in from an edge on the drawer curve; it leaves faster on a plain ease-out. */
export const sheetPopupMotion =
	"transition-[opacity,translate] duration-300 ease-drawer data-starting-style:opacity-0 data-ending-style:opacity-0 data-ending-style:duration-200 data-ending-style:ease-out motion-reduce:data-starting-style:translate-x-0 motion-reduce:data-ending-style:translate-x-0 motion-reduce:data-starting-style:translate-y-0 motion-reduce:data-ending-style:translate-y-0"
