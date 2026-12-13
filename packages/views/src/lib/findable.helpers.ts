import { Number as Num, Option, Schema } from "effect"
import type { Instance } from "./virtualizer.helpers"

// Framework-free state, ids and helpers the Effect UI kit reads.

// Find in page (Cmd+F) for a virtualized list, after ui-sdk.dev's `findable`: rows outside the
// window get `hidden="until-found"` stand-ins before and after it, in list order. On `beforematch`
// the stand-in moves to its row's offset, so the browser's own scroll brings the row on screen.

export const FindableSide = Schema.Literals(["before", "after"])
export type FindableSide = typeof FindableSide.Type

/** The row the browser matched, and the layer its stand-in is in. */
export const FindableMatch = Schema.Struct({ index: Schema.Number, side: FindableSide })
export type FindableMatch = typeof FindableMatch.Type

/** The found row; `isRendered` once a window held it, so the next window without it ends the find. */
export const Found = Schema.Struct({ ...FindableMatch.fields, isRendered: Schema.Boolean })
export type Found = typeof Found.Type

export const foundOf = (match: FindableMatch): Found => ({ ...match, isRendered: false })

/** The found row after a new window: kept until its row has rendered and then left the window. */
export const foundAfterWindow = (
	found: Option.Option<Found>,
	rendered: ReadonlyArray<number>,
): Option.Option<Found> =>
	Option.flatMap(found, (row) => {
		const isRendered = rendered.includes(row.index)
		if (isRendered === row.isRendered) return found
		return isRendered ? Option.some({ ...row, isRendered }) : Option.none()
	})
export const SIDE_ATTRIBUTE = "findable-side"

/**
 * Listens for the browser's `beforematch` under `scroller`: the matched stand-in moves to its row's
 * offset (in the list container's coordinates, `start - scrollMargin`), and the match is reported.
 */
export const bindFindable = (
	scroller: HTMLElement,
	virtualizer: Instance,
	onMatch: (match: FindableMatch) => void,
): (() => void) => {
	const onBeforeMatch = (event: Event) => {
		const target = event.target
		if (!(target instanceof HTMLElement)) return
		const index = Number(target.dataset.findableIndex)
		if (target.dataset.findableIndex === undefined || !Number.isInteger(index)) return
		const side = target.closest<HTMLElement>(`[data-${SIDE_ATTRIBUTE}]`)?.dataset.findableSide
		if (side !== "before" && side !== "after") return
		// A row the virtualizer has not counted yet has no offset to scroll to.
		const item = virtualizer.measurementsCache[index]
		if (item === undefined) return
		target.style.top = `${Num.subtract(item.start, virtualizer.options.scrollMargin)}px`
		target.style.height = `${item.size}px`
		onMatch({ index, side })
	}
	scroller.addEventListener("beforematch", onBeforeMatch)
	return () => scroller.removeEventListener("beforematch", onBeforeMatch)
}
