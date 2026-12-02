import { Effect, Option, Queue, Schema, Stream } from "effect"
import { Command, Mount, type Update } from "foldkit"
import * as Dom from "foldkit/dom"
import { defineMessageUnion } from "@maple/views/data/tagged-union"
import { watchIndicator, IndicatorRect, nextTabIndex, TabKey, isSameRect, Model } from "./tabs.helpers"
export {
	watchIndicator,
	IndicatorRect,
	nextTabIndex,
	TabKey,
	isSameRect,
	Model,
	ActivationDirection,
} from "./tabs.helpers"

export const init = (config: {
	readonly idBase: number
	readonly values: ReadonlyArray<string>
	readonly selected: string
}): Model => ({
	idBase: config.idBase,
	values: config.values,
	selected: config.selected,
	highlightedIndex: Math.max(0, config.values.indexOf(config.selected)),
	activationDirection: "none",
	maybeIndicator: Option.none(),
})

export const tabId = (model: Model, index: number): string => `base-ui-_r_${model.idBase + index}_`
export const panelId = (model: Model): string => `base-ui-_r_${model.idBase + model.values.length}_`

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedTab: { index: Schema.Number },
	PressedTabKey: { key: TabKey },
	MeasuredIndicator: { rect: IndicatorRect },
	CompletedFocusTab: {},
})
export type Message = typeof Message.Type

export const FocusTab = /* @__PURE__ */ Command.define("FocusTab", {
	args: { id: Schema.String },
	messages: [Message.CompletedFocusTab],
	execute: ({ id }) =>
		Dom.focus(`[id="${id}"]`).pipe(Effect.ignore, Effect.as(Message.CompletedFocusTab())),
})

type UpdateReturn = Update.Return<Model, Message>

const nextHighlight = (model: Model, key: TabKey): number =>
	nextTabIndex(model.highlightedIndex, model.values.length, key)

export const update = (model: Model, message: Message): UpdateReturn =>
	Message.match<UpdateReturn>(message, {
		ClickedTab: ({ index }) => {
			const value = model.values[index]
			if (value === undefined) return { model }
			const previous = model.values.indexOf(model.selected)
			if (value === model.selected) return { model: { ...model, highlightedIndex: index } }
			return {
				model: {
					...model,
					selected: value,
					highlightedIndex: index,
					activationDirection: index > previous ? "right" : "left",
				},
			}
		},
		PressedTabKey: ({ key }) => {
			const highlightedIndex = nextHighlight(model, key)
			return {
				model: { ...model, highlightedIndex },
				commands: [FocusTab({ id: tabId(model, highlightedIndex) })],
			}
		},
		MeasuredIndicator: ({ rect }) =>
			Option.exists(model.maybeIndicator, (current) => isSameRect(current, rect))
				? { model }
				: { model: { ...model, maybeIndicator: Option.some(rect) } },
		CompletedFocusTab: () => ({ model }),
	})

type MeasuredIndicator = typeof Message.MeasuredIndicator.Type

const observeIndicator = (list: HTMLElement): Stream.Stream<MeasuredIndicator> =>
	Stream.callback<MeasuredIndicator>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() =>
				watchIndicator(list, (rect) => Queue.offerUnsafe(queue, Message.MeasuredIndicator({ rect }))),
			),
			(cleanup) => Effect.sync(cleanup),
		).pipe(Effect.flatMap(() => Effect.never)),
	)

/** On the tab list: reports the indicator rect on mount, on resize and when the selection moves. */
export const MeasureTabIndicator = /* @__PURE__ */ Mount.defineStream("MeasureTabIndicator", {
	messages: [Message.MeasuredIndicator],
	execute: ({ element, viewStateChanges }) =>
		viewStateChanges.pipe(
			Stream.switchMap((viewState) =>
				viewState === "Live" && element instanceof HTMLElement
					? observeIndicator(element)
					: Stream.never,
			),
		),
})
