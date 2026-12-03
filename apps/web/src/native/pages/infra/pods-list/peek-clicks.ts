// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A plain click on a pod row peeks instead of following its link; a modified or middle click still
 * navigates. The listener prevents the click and reports the row's `data-peek-key` (`podKey`).
 */
import { Mount } from "@effect/ui"
import { Effect, Queue, Stream } from "effect"

export const TrackPodPeekClicks = Mount.makeStream("TrackPodPeekClicks", {}, (element: HTMLElement) =>
	Stream.callback<string>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onClick = (event: MouseEvent) => {
					const isPlain =
						event.button === 0 &&
						!event.metaKey &&
						!event.ctrlKey &&
						!event.shiftKey &&
						!event.altKey
					const row =
						event.target instanceof Element ? event.target.closest("a[data-peek-key]") : null
					const key = row?.getAttribute("data-peek-key")
					if (!isPlain || key === null || key === undefined) return
					event.preventDefault()
					Queue.offerUnsafe(queue, key)
				}
				element.addEventListener("click", onClick)
				return onClick
			}),
			(onClick) => Effect.sync(() => element.removeEventListener("click", onClick)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)
