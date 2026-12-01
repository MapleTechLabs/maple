// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Effect, Option, type Scope, Stream } from "effect"
import { type AnchoredEvent, type AnchoredOptions, outsidePresses } from "../ui/overlay/anchored"
import { lockBodyScroll, manageFocus, markOutside } from "../ui/overlay/portal"
import { anchorPosition } from "../ui/overlay/position"

// `../ui/overlay/anchored`'s Mount body for an Effect UI popup. Effect UI's renderer removes and
// reorders a node through the parent it rendered it in, so the portal cannot move to `<body>`:
// it stays where the view draws it and rises to the top layer as a manual popover instead.

/** The UA popover box, undone: the portal is a 0x0 anchor at the viewport origin. */
const TOP_LAYER_STYLE = {
	position: "fixed",
	inset: "0px auto auto 0px",
	width: "0px",
	height: "0px",
	margin: "0px",
	padding: "0px",
	border: "0px",
	background: "transparent",
	overflow: "visible",
	color: "inherit",
}

/** Shows `root` in the top layer, above dialogs opened before it, until the scope closes. */
export const raiseToTopLayer = (root: Element): Effect.Effect<void, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => {
			if (!(root instanceof HTMLElement) || typeof root.showPopover !== "function") return
			root.setAttribute("popover", "manual")
			Object.assign(root.style, TOP_LAYER_STYLE)
			root.showPopover()
		}),
		() =>
			Effect.sync(() => {
				if (root instanceof HTMLElement && root.isConnected && root.matches(":popover-open")) {
					root.hidePopover()
				}
			}),
	)

const MOUNTED: AnchoredEvent = { _tag: "Mounted" }

/** `anchoredPopup` with the top layer in place of the move to `<body>`. */
export const anchoredTopLayer = (root: Element, options: AnchoredOptions): Stream.Stream<AnchoredEvent> =>
	Stream.unwrap(
		Effect.gen(function* () {
			yield* raiseToTopLayer(root)
			if (Option.isSome(options.markOutside)) yield* markOutside(root, options.markOutside.value)
			if (options.lockScroll) yield* lockBodyScroll
			const positioner = root.querySelector(options.positionerSelector)
			const popup = root.querySelector(options.popupSelector)
			if (!(positioner instanceof HTMLElement) || !(popup instanceof HTMLElement)) {
				return Stream.make(MOUNTED)
			}
			if (Option.isSome(options.focus)) yield* manageFocus(popup, options.focus.value)
			const { afterPlace, placeInstead } = options
			const placements = anchorPosition(
				positioner,
				options.config,
				(placed, side) => afterPlace?.(placed, popup, side),
				(placed) => placeInstead?.(placed, popup) ?? false,
			).pipe(Stream.map((placed): AnchoredEvent => ({ _tag: "Placed", placed })))
			return Stream.concat(
				Stream.make(MOUNTED),
				Stream.merge(placements, outsidePresses(root, options.insideSelectors)),
			)
		}),
	)
