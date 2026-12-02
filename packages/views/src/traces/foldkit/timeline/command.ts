import { SIDEBAR_WIDTH_STORAGE_KEY } from "../../trace-timeline-types"
import { readLocalStorage } from "@maple/ui/lib/local-storage"
import { Effect, Option, Queue, Schema, Stream } from "effect"
import { Command, Mount } from "foldkit"
import { measureScroller, requestRowScroll } from "../../timeline/measure"
import { Message } from "./message"

/** The stored sidebar width; clamping happens in `update`. */
export const ReadSidebarWidth = /* @__PURE__ */ Command.define("ReadTraceTimelineSidebarWidth", {
	messages: [Message.CompletedReadSidebarWidth],
	execute: Effect.sync(() =>
		Message.CompletedReadSidebarWidth({
			width: Option.getOrNull(
				Option.filter(
					Option.map(readLocalStorage(SIDEBAR_WIDTH_STORAGE_KEY), Number),
					Number.isFinite,
				),
			),
		}),
	),
})

/** `/`: focus the timeline's search box (`searchInputRef.current?.focus()`). */
export const FocusSearch = /* @__PURE__ */ Command.define("FocusTraceTimelineSearch", {
	messages: [Message.CompletedFocusSearch],
	execute: Effect.sync(() => {
		document.querySelector<HTMLInputElement>('input[placeholder="Search spans…"]')?.focus()
		return Message.CompletedFocusSearch()
	}),
})

/**
 * `rowVirtualizer.scrollToIndex(index, { align: "auto" })`, delivered to the body's Mount after the
 * next paint, once the rows rendered.
 */
export const ScrollToRow = /* @__PURE__ */ Command.define("ScrollTraceTimelineToRow", {
	args: { index: Schema.Number },
	messages: [Message.CompletedScrollRequest],
	execute: ({ index }) =>
		Effect.callback<typeof Message.CompletedScrollRequest.Type>((resume) => {
			const handle = requestAnimationFrame(() => {
				requestRowScroll(index)
				resume(Effect.succeed(Message.CompletedScrollRequest()))
			})
			return Effect.sync(() => cancelAnimationFrame(handle))
		}),
})

type MeasureMessage = typeof Message.MeasuredScroller.Type

/** The body scroller: its size plus the scroll requests above. */
export const MeasureTimelineBody = /* @__PURE__ */ Mount.defineStream("MeasureTraceTimelineBody", {
	messages: [Message.MeasuredScroller],
	execute: ({ element, viewStateChanges }) =>
		viewStateChanges.pipe(
			Stream.switchMap((viewState) =>
				viewState === "Live" && element instanceof HTMLElement
					? measureScroller<MeasureMessage>(element, Message.MeasuredScroller)
					: Stream.never,
			),
		),
})

/**
 * The row toggle's ⌥-click (`event.altKey`): Foldkit's click carries no modifiers, so the rows
 * listen first (capture) and, with ⌥ held, report the subtree toggle instead of the plain one.
 */
export const MountAltToggle = /* @__PURE__ */ Mount.defineStream("MountTimelineAltToggle", {
	messages: [Message.AltClickedToggleCollapse],
	execute: ({ element }) =>
		Stream.callback<typeof Message.AltClickedToggleCollapse.Type>((queue) =>
			Effect.acquireRelease(
				Effect.sync(() => {
					const onClick = (event: Event) => {
						if (!(event instanceof MouseEvent) || !event.altKey) return
						const toggle =
							event.target instanceof Element
								? event.target.closest("[data-toggle-span]")
								: null
						const spanId = toggle?.getAttribute("data-toggle-span")
						if (spanId === null || spanId === undefined) return
						event.stopPropagation()
						Queue.offerUnsafe(queue, Message.AltClickedToggleCollapse({ spanId }))
					}
					element.addEventListener("click", onClick, true)
					return onClick
				}),
				(onClick) => Effect.sync(() => element.removeEventListener("click", onClick, true)),
			).pipe(Effect.flatMap(() => Effect.never)),
		),
})
