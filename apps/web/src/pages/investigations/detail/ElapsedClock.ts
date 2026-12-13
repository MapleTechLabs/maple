// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Subscription, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { Typography } from "@maple/views/kit/Typography"
import { splitDuration } from "@maple/web-data/investigations/display"
import { Number as Num, Clock, Duration, Effect, Schema, Stream } from "effect"

// A running pass's elapsed time, counting up once a second in its own component: the tick redraws
// this figure, not the investigation page around it.

export const ElapsedClockProps = Schema.Struct({
	/** When the pass started, epoch ms. */
	sinceMs: Schema.Number,
	/** The page's clock when this mounts; the component reads its own after that. */
	nowMs: Schema.Number,
	/** `stat`: the verdict card's big figure. `inline`: the canvas caption's ` · 1:05min`. */
	variant: Schema.Literals(["stat", "inline"]),
})
export type ElapsedClockProps = typeof ElapsedClockProps.Type

const ElapsedClockMessage = UiSchema.TaggedEnum({ Ticked: { nowMs: Schema.Number } })

const tick = Stream.tick(Duration.seconds(1)).pipe(
	Stream.drop(1),
	Stream.mapEffect(() =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ElapsedClockMessage.Ticked({ nowMs })),
	),
)

/** `ElapsedClock(h, { key, props: { sinceMs, nowMs, variant } })`. */
export const ElapsedClock = Html.component({
	name: "ElapsedClock",
	props: ElapsedClockProps,
	model: Schema.Struct({ nowMs: Schema.Number }),
	message: ElapsedClockMessage,
}).make({
	init: ({ props }) => ({ nowMs: props.nowMs }),
	update: {
		Ticked: ($, { nowMs }) => $.evolve({ nowMs }),
	},
	subscriptions: () => [Subscription.make("elapsed-clock", true, () => tick)],
	view: (h, model) => {
		// A page clock read after this mounted is newer than the component's own.
		const elapsed = splitDuration(
			Num.ReducerMax.combine(
				0,
				Num.subtract(Num.ReducerMax.combine(model.nowMs, h.props.nowMs), h.props.sinceMs),
			),
		)
		return h.props.variant === "stat"
			? StatFigure(h, { value: elapsed.value, unit: elapsed.unit, valueClassName: "text-foreground" })
			: Typography(h, { tone: "foreground" }).children(` · ${elapsed.value}${elapsed.unit}`)
	},
})
