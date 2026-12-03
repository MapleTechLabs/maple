// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component, Mount } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Effect } from "effect"
import { applyScrollOverflow, type ScrollAreaOverflowY, trackScrollbar } from "../ui/scroll-area.helpers"
import {
	scrollAreaStyles,
	scrollAreaThumbStyles,
	scrollAreaViewportFadeStyles,
	scrollAreaViewportGutterStyles,
	scrollAreaViewportStyles,
	scrollBarStyles,
} from "../ui/scroll-area.styles"
import { styleText } from "./style-text"

// `ScrollArea` (Effect UI), drawn as `../ui/scroll-area` draws it. The builder that comes back is
// the viewport inside the root: the caller's children, handlers and mount land on it.

export type { ScrollAreaOverflowY } from "../ui/scroll-area.helpers"

/** Base UI hides the viewport's native scrollbar with this class and an injected rule (styles.css). */
const DISABLE_SCROLLBAR = "base-ui-disable-scrollbar"

export type ScrollAreaOptions = Readonly<{
	className?: string | undefined
	scrollFade?: boolean | undefined
	scrollbarGutter?: boolean | undefined
	/** Base UI's `data-id` is `<root id>-viewport`. */
	idPrefix: string
	/** Renders the vertical scrollbar Base UI shows once content overflows. */
	overflowY?: ScrollAreaOverflowY | undefined
	/** Renders the scrollbar for `TrackScrollbar` to size and show, with no static state. */
	hasMeasuredScrollbar?: boolean | undefined
}>

type StateAttrs = Readonly<Record<string, string | undefined>>
const OVERFLOWING = { "data-has-overflow-y": "", "data-overflow-y-end": "" } satisfies StateAttrs
const NOT_OVERFLOWING = {} satisfies StateAttrs

const VerticalScrollbar = <M>(
	h: Html.H<M>,
	idPrefix: string,
	overflowY: ScrollAreaOverflowY,
	state: StateAttrs,
) =>
	h.div
		.attrs({
			"aria-hidden": "true",
			class: scrollBarStyles,
			...state,
			"data-id": `${idPrefix}-scrollbar`,
			"data-orientation": "vertical",
			"data-slot": "scroll-area-scrollbar",
			style: styleText({
				position: "absolute",
				"touch-action": "none",
				"user-select": "none",
				top: "0px",
				bottom: "var(--scroll-area-corner-height)",
				"inset-inline-end": "0px",
				"--scroll-area-thumb-height": `${overflowY.thumbHeightPx}px`,
			}),
		})
		.children(
			h.div.attrs({
				class: scrollAreaThumbStyles,
				"data-orientation": "vertical",
				"data-slot": "scroll-area-thumb",
				style: styleText({
					height: "var(--scroll-area-thumb-height)",
					transform: "translate3d(0px, 0px, 0px)",
				}),
			}),
		)

/** `<ScrollArea>`: Base UI's root and viewport, plus the vertical scrollbar when it overflows. */
export const ScrollArea = <M>(h: Html.H<M>, options: ScrollAreaOptions) => {
	const { overflowY } = options
	const state: StateAttrs = overflowY === undefined ? NOT_OVERFLOWING : OVERFLOWING
	const scrollbar =
		overflowY !== undefined
			? VerticalScrollbar(h, options.idPrefix, overflowY, state)
			: options.hasMeasuredScrollbar === true
				? VerticalScrollbar(h, options.idPrefix, { endPx: 0, thumbHeightPx: 0 }, NOT_OVERFLOWING)
				: null
	return h.div
		.attrs({
			class: `${cn(
				scrollAreaViewportStyles,
				options.scrollFade === true && scrollAreaViewportFadeStyles,
				options.scrollbarGutter === true && scrollAreaViewportGutterStyles,
			)} ${DISABLE_SCROLLBAR}`,
			...state,
			"data-id": `${options.idPrefix}-viewport`,
			"data-slot": "scroll-area-viewport",
			role: "presentation",
			style: styleText({
				overflow: "scroll",
				"--scroll-area-overflow-x-start": "0px",
				"--scroll-area-overflow-x-end": "0px",
				"--scroll-area-overflow-y-start": "0px",
				"--scroll-area-overflow-y-end": `${overflowY?.endPx ?? 0}px`,
			}),
			tabindex: overflowY === undefined ? "-1" : "0",
		})
		.forward((viewport) =>
			h.div
				.attrs({
					class: cn(scrollAreaStyles, options.className),
					...state,
					role: "presentation",
					style: styleText({
						position: "relative",
						"--scroll-area-corner-height": "0px",
						"--scroll-area-corner-width": "0px",
					}),
				})
				.children(viewport, scrollbar),
		)
}

/**
 * On a viewport drawn with `hasMeasuredScrollbar`: Base UI's overflow variables and edge flags for
 * the fade masks, and the thumb size and hover state, kept current while the viewport lives.
 */
export const TrackScrollbar = Mount.make("TrackScrollbar", {}, (viewport: HTMLElement) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			applyScrollOverflow(viewport)
			const onScroll = () => applyScrollOverflow(viewport)
			viewport.addEventListener("scroll", onScroll, { passive: true })
			const untrack = trackScrollbar(viewport)
			return () => {
				viewport.removeEventListener("scroll", onScroll)
				untrack()
			}
		}),
		(release) => Effect.sync(release),
	).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
)
