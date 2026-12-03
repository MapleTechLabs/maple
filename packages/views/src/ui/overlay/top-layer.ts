import { Array as Arr, Effect, type Scope } from "effect"

/**
 * The browser top layer for overlays drawn in place, and the order overlays opened in. Effect UI
 * hears events on a mount's container and removes a node from the parent it drew it in, so a
 * portal cannot move to `<body>`: it rises to the top layer as a manual popover instead.
 */

/** Portals in the order they opened (lifted or moved to `<body>`), the last one topmost. */
let opened: ReadonlyArray<Element> = []

/** Regions kept above every overlay (the toast stack), re-shown after each overlay rises. */
let pinned: ReadonlyArray<HTMLElement> = []

/** Records `element` as the newest open overlay until the scope closes. */
export const trackOpen = (element: Element): Effect.Effect<void, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => {
			opened = Arr.append(opened, element)
		}),
		() =>
			Effect.sync(() => {
				opened = Arr.filter(opened, (other) => other !== element)
			}),
	)

/** The portals still in the page, in open order. */
export const openOrder = (): ReadonlyArray<Element> => Arr.filter(opened, (element) => element.isConnected)

const isShown = (element: HTMLElement): boolean => element.matches(":popover-open")

/** An element the popover API can show (not on the server, where nothing is drawn). */
const canPopover = (element: Element): element is HTMLElement =>
	typeof HTMLElement !== "undefined" &&
	element instanceof HTMLElement &&
	typeof element.showPopover === "function"

/** Hide and show again: a popover shown last is drawn last, above the rest of the top layer. */
const reshow = (region: HTMLElement): void => {
	if (!region.isConnected) return
	const focused = document.activeElement
	if (isShown(region)) region.hidePopover()
	region.showPopover()
	// Hiding a popover can move focus out of it: a focused toast button keeps it.
	if (focused instanceof HTMLElement && region.contains(focused) && document.activeElement !== focused) {
		focused.focus({ preventScroll: true })
	}
}

/** Puts the pinned regions back above everything else in the top layer. */
const raisePinned = (): void => Arr.forEach(pinned, reshow)

/** The popover UA styles undone: a 0x0 fixed box at the viewport's corner that clips nothing. */
const LIFTED_STYLE: ReadonlyArray<readonly [string, string]> = [
	["position", "fixed"],
	["inset", "0px auto auto 0px"],
	["width", "0px"],
	["height", "0px"],
	["margin", "0px"],
	["padding", "0px"],
	["border", "0px"],
	["overflow", "visible"],
	["background", "transparent"],
	["color", "inherit"],
]

/**
 * `root` as a manual popover shown in place until the scope closes; `afterShow` runs after every
 * show. Its fixed children still cover the viewport and an absolute positioner is placed from the
 * viewport's corner, so markup and placement match a portal at the end of `<body>`.
 */
const showInTopLayer = (
	root: Element,
	afterShow: () => void,
	liftedStyle: ReadonlyArray<readonly [string, string]> = LIFTED_STYLE,
): Effect.Effect<void, never, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.sync(() => {
			if (!canPopover(root)) return undefined
			const style = root.getAttribute("style")
			root.setAttribute("popover", "manual")
			Arr.forEach(liftedStyle, ([name, value]) => root.style.setProperty(name, value))
			const show = () => {
				if (!root.isConnected || isShown(root)) return
				root.showPopover()
				afterShow()
			}
			// A re-insert by the renderer (a keyed move) hides a showing popover: show it again.
			const onToggle = (event: Event) => {
				if ("newState" in event && event.newState === "closed") queueMicrotask(show)
			}
			root.addEventListener("toggle", onToggle)
			show()
			return { root, style, onToggle }
		}),
		(lifted) =>
			Effect.sync(() => {
				if (lifted === undefined) return
				const { root, style, onToggle } = lifted
				root.removeEventListener("toggle", onToggle)
				if (isShown(root)) root.hidePopover()
				root.removeAttribute("popover")
				if (style === null) root.removeAttribute("style")
				else root.setAttribute("style", style)
			}),
	).pipe(Effect.asVoid)

/**
 * An overlay's portal lifted above the page in place, the newest in open order, with the pinned
 * regions put back above it.
 */
export const liftToTopLayer = (root: Element): Effect.Effect<void, never, Scope.Scope> =>
	Effect.andThen(trackOpen(root), showInTopLayer(root, raisePinned))

/** The popover UA box undone for an element that places itself: its own size, place and look stay. */
const PLACED_STYLE: ReadonlyArray<readonly [string, string]> = [
	["position", "fixed"],
	["inset", "auto"],
	["margin", "0px"],
	["padding", "0px"],
]

/**
 * A fixed element that places itself (a suggestion list under its field), lifted out of a
 * transformed popup in place; `place` runs after every show and sets its coordinates. Unlike
 * `liftToTopLayer`, whose root is a 0x0 portal box, the element keeps its own size and look.
 */
export const liftPlacedToTopLayer = (
	root: Element,
	place: () => void,
): Effect.Effect<void, never, Scope.Scope> =>
	Effect.andThen(
		trackOpen(root),
		showInTopLayer(
			root,
			() => {
				place()
				raisePinned()
			},
			PLACED_STYLE,
		),
	)

/**
 * `region` kept above every overlay while it is mounted: it sits in the top layer itself and is
 * shown again whenever an overlay rises, so a toast stays over an open dialog as it did when
 * overlays were portals at the end of `<body>`.
 */
export const pinAboveOverlays = (region: Element): Effect.Effect<void, never, Scope.Scope> =>
	canPopover(region)
		? Effect.andThen(
				Effect.acquireRelease(
					Effect.sync(() => {
						pinned = Arr.append(pinned, region)
					}),
					() =>
						Effect.sync(() => {
							pinned = Arr.filter(pinned, (other) => other !== region)
						}),
				),
				showInTopLayer(region, () => undefined),
			)
		: Effect.void
