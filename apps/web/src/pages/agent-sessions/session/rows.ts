/** The class strings the Overview's check, score and coverage rows share. */

/**
 * The dot, name and detail columns every check, score and coverage row lines up on. On a narrow page
 * the detail goes under the name.
 */
export const ROW_GRID =
	"grid grid-cols-[0.75rem_minmax(0,1fr)] items-baseline gap-x-3 [&>:nth-child(3)]:col-start-2 @xl/page:grid-cols-[0.75rem_9.5rem_minmax(0,1fr)] @xl/page:[&>:nth-child(3)]:col-start-3"

/** A list of rows ruled above, below and between. */
export const DIVIDED_ROWS = "divide-y divide-border border-border border-y"
