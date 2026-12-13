// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "effect/ui"
import { Align, measurePosition, PopupPosition, Side } from "@maple/views/kit/anchor"
import { unclaimedEscapes } from "@maple/views/kit/overlay/anchored"
import { lockBodyScroll, manageFocus, markOutside, trapFocus } from "@maple/views/kit/overlay/portal"
import { liftToTopLayer } from "@maple/views/kit/overlay/top-layer"
import { applyScrollOverflow } from "@maple/views/kit/scroll-area.helpers"
import { Number as Num, Array as Arr, Effect, Option, Schema, Stream } from "effect"

// The frame's DOM work (Effect UI): the nav's overflow fade and active-row reveal, the mobile sheet's
// top layer, focus and Escape, and the open menu's anchor position, as `shell/mounts` did for Foldkit.

/**
 * Scrolls the nav so the open section (its row and every sub-item) clears the pinned footer, or
 * the active row alone when the section is taller than the nav.
 */
const revealActiveRow = (viewport: HTMLElement): void => {
	const rows = viewport.querySelectorAll<HTMLElement>('[data-active="true"]')
	const row = rows.item(Num.decrement(rows.length))
	if (row === null) return
	const section = row.closest<HTMLElement>('[data-sidebar="menu-item"]') ?? row
	// Past the scroll area's 1.5rem edge fades, so the last sub-item reads at full strength.
	const margin = 28
	const target =
		Num.sum(section.offsetHeight, Num.multiply(2, margin)) <= viewport.clientHeight ? section : row
	const top = Num.sum(
		Num.subtract(target.getBoundingClientRect().top, viewport.getBoundingClientRect().top),
		viewport.scrollTop,
	)
	const bottom = Num.sum(top, target.offsetHeight)
	if (top < Num.sum(viewport.scrollTop, margin))
		viewport.scrollTop = Num.ReducerMax.combine(0, Num.subtract(top, margin))
	else if (bottom > Num.subtract(Num.sum(viewport.scrollTop, viewport.clientHeight), margin))
		viewport.scrollTop = Num.sum(Num.subtract(bottom, viewport.clientHeight), margin)
}

/** Which rows are active: a re-render that leaves them alone doesn't move the nav. */
const activeKeyOf = (viewport: HTMLElement): string =>
	Arr.join(
		Arr.map(
			Arr.fromIterable(viewport.querySelectorAll('[data-active="true"]')),
			(row) => row.getAttribute("href") ?? "",
		),
		" ",
	)

/** The sidebar nav's `ScrollArea` overflow (its bottom fade), kept current on scroll and resize. */
export const MeasureSidebarOverflow = Mount.makeStream(
	"MeasureSidebarOverflow",
	{},
	(element: HTMLElement): Stream.Stream<never> =>
		Stream.unwrap(
			Effect.acquireRelease(
				Effect.sync(() => {
					const measure = () => applyScrollOverflow(element)
					const observer = new ResizeObserver(measure)
					observer.observe(element)
					if (element.firstElementChild !== null) observer.observe(element.firstElementChild)
					element.addEventListener("scroll", measure, { passive: true })
					revealActiveRow(element)
					// A route change moves the active row (or opens a section): bring it into view too.
					const seen = { key: activeKeyOf(element) }
					const routed = new MutationObserver(() => {
						const key = activeKeyOf(element)
						if (key === seen.key) return
						seen.key = key
						revealActiveRow(element)
					})
					routed.observe(element, {
						subtree: true,
						childList: true,
						attributes: true,
						attributeFilter: ["data-active"],
					})
					measure()
					return { observer, measure, routed }
				}),
				(handles) =>
					Effect.sync(() => {
						handles.routed.disconnect()
						handles.observer.disconnect()
						element.removeEventListener("scroll", handles.measure)
					}),
			).pipe(Effect.as(Stream.never)),
		),
)

/**
 * The mobile nav sheet, on its popup: its portal lifted to the top layer, the page hidden from
 * assistive tech, scroll locked, focus trapped and moved in; Escape dismisses it.
 */
export const MountMobileSheet = Mount.makeStream(
	"MountMobileSheet",
	{},
	(popup: HTMLElement): Stream.Stream<void> =>
		Stream.unwrap(
			Effect.gen(function* () {
				const portal = popup.closest<HTMLElement>("[data-base-ui-portal]") ?? popup
				yield* liftToTopLayer(portal)
				yield* markOutside(portal, { mark: true, ariaHidden: true })
				yield* lockBodyScroll
				yield* trapFocus(portal, popup)
				yield* manageFocus(popup, { returnFocusId: Option.none(), initialFocus: "popup" })
				return unclaimedEscapes(portal)
			}),
		),
)

/**
 * Positions the open menu's positioner against its trigger (Base UI's anchor positioning), on
 * insert and on every viewport resize; lifts the menu's portal into the top layer and moves focus
 * into the popup like Base UI on open.
 */
export const PositionShellMenu = Mount.makeStream(
	"PositionShellMenu",
	{
		args: {
			triggerId: Schema.String,
			popupId: Schema.String,
			side: Side,
			align: Align,
			sideOffset: Schema.Number,
		},
	},
	(element: HTMLElement, { triggerId, popupId, side, align, sideOffset }): Stream.Stream<PopupPosition> => {
		const measure = () =>
			Stream.fromIterable(
				Option.toArray(
					Option.fromUndefinedOr(
						measurePosition(element, triggerId, { side, align, sideOffset, alignOffset: 0 }),
					),
				),
			)
		const initial = Stream.unwrap(
			Effect.gen(function* () {
				const portal = element.closest("[data-base-ui-portal]")
				if (portal !== null) yield* liftToTopLayer(portal)
				const popup = element.ownerDocument.getElementById(popupId)
				// An `autoFocus` field inside (the namespace search) keeps the focus it took.
				if (popup instanceof HTMLElement && !popup.contains(element.ownerDocument.activeElement))
					popup.focus({ preventScroll: true })
				return measure()
			}),
		)
		const resized = Stream.fromEventListener<UIEvent>(window, "resize").pipe(Stream.flatMap(measure))
		return Stream.concat(initial, resized)
	},
)

export { PopupPosition }
