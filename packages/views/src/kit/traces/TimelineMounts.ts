// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Command, Component, Mount } from "effect/ui"
import { readLocalStorage } from "@maple/ui/lib/local-storage"
import { Effect, Option, Queue, Schema, Stream, String as Str } from "effect"
import { TIMELINE_KEYS } from "../../traces/timeline/derive"
import { measureScroller, requestRowScroll, type ScrollerSize } from "../../traces/timeline/measure"
import { SIDEBAR_WIDTH_STORAGE_KEY } from "../../traces/trace-timeline-types"
import { SPAN_SEARCH_PLACEHOLDER } from "./SpanSearchBar"

// The Timeline's DOM work (Effect UI), as `../../traces/timeline/command`: the stored label width,
// focusing the search, scrolling a row into view, measuring the body and the timeline's own keys.

/** The stored sidebar width; clamping happens in `update`. */
export const ReadSidebarWidth = Command.make("ReadTraceTimelineSidebarWidth", {}, () =>
	Effect.sync(() =>
		Option.getOrNull(
			Option.filter(Option.map(readLocalStorage(SIDEBAR_WIDTH_STORAGE_KEY), Number), Number.isFinite),
		),
	),
)

/** `/`: focus the timeline's search box (`searchInputRef.current?.focus()`). */
export const FocusTimelineSearch = Command.make("FocusTraceTimelineSearch", {}, () =>
	Effect.sync(() => {
		document.querySelector<HTMLInputElement>(`input[placeholder="${SPAN_SEARCH_PLACEHOLDER}"]`)?.focus()
		return Component.noop
	}),
)

/** Brings row `index` into view after the next paint, once the rows rendered. */
export const ScrollTimelineToRow = Command.make(
	"ScrollTraceTimelineToRow",
	{ args: { index: Schema.Number } },
	({ index }) =>
		Effect.callback<typeof Component.noop>((resume) => {
			const handle = requestAnimationFrame(() => {
				requestRowScroll(index)
				resume(Effect.succeed(Component.noop))
			})
			return Effect.sync(() => cancelAnimationFrame(handle))
		}),
)

/** On the body scroller: its size on each change; it also answers `ScrollTimelineToRow`. */
export const MeasureTimelineBody = Mount.makeStream("MeasureTraceTimelineBody", {}, (scroller: HTMLElement) =>
	measureScroller<ScrollerSize>(scroller, (size) => size),
)

/** A key the timeline takes, with Shift. */
export type TimelineKey = Readonly<{ key: string; isShift: boolean }>

/**
 * On the timeline: its own keys, only while the timeline itself has focus (not a control in it),
 * as Foldkit's `OnKeyDownSelfPreventDefault`. Element handlers cannot tell the target apart.
 */
export const TrackTimelineKeys = Mount.makeStream("TrackTimelineKeys", {}, (element: HTMLElement) =>
	Stream.callback<TimelineKey>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onKeyDown = (event: KeyboardEvent) => {
					if (event.target !== element || !TIMELINE_KEYS.has(Str.toLowerCase(event.key))) return
					event.preventDefault()
					Queue.offerUnsafe(queue, { key: event.key, isShift: event.shiftKey })
				}
				element.addEventListener("keydown", onKeyDown)
				return onKeyDown
			}),
			(onKeyDown) => Effect.sync(() => element.removeEventListener("keydown", onKeyDown)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
