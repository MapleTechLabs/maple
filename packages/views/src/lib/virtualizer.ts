import { Stream } from "effect"
import type { Mount } from "foldkit"
export {
	virtualizerStream,
	splitAttribute,
	scrollMarginOf,
	sameRows,
	rowMountObserver,
	type Instance,
	pageScrollerOf,
	measureRow,
	batchedOnChange,
	DOM_OPTIONS,
} from "./virtualizer.helpers"

/** A Mount's stream: `run` on its element while the view is live (not a time-travel view). */
export const whileLive = <A>(
	element: Element,
	viewStateChanges: Stream.Stream<Mount.ViewState>,
	run: (element: HTMLElement) => Stream.Stream<A>,
): Stream.Stream<A> =>
	viewStateChanges.pipe(
		Stream.switchMap((viewState) =>
			viewState === "Live" && element instanceof HTMLElement ? run(element) : Stream.never,
		),
	)
