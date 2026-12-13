// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { Pressable } from "@maple/views/kit/Pressable"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { Message, type Model, type FlightPhase } from "./model/scene3d"
import "./flight.css"

export const FlightView = <M>(h: Html.H<M>, model: Model, toMessage: (message: Message) => M) => {
	const action = (phase: FlightPhase) => toMessage(Message.ChangedFlight({ phase }))
	const phase = model.flight
	const playing = phase === "playing"
	const ready = phase === "ready"
	const paused = phase === "paused"
	const instrument = (name: string) => h.span.attr("data-air", name)
	const stat = (name: string, label: string) =>
		h.div.class("air-stat").children(h.span(label), instrument(name))
	return h.div.class("air-deck").children(
		h.div.class("air-controls").children(
			playing
				? Pressable(h, { className: "air-key", label: "Pause flight" })
						.on("click", action("paused"))
						.children(Icon(h, "MediaPauseIcon"))
				: Pressable(h, { className: "air-key", isSelected: model.sound })
						.on("click", toMessage(Message.ClickedSound()))
						.children(model.sound ? "Sound on" : "Sound off"),
			Pressable(h, { className: "air-key" }).on("click", action(null)).children("Exit"),
		),
		playing
			? h.div
					.class("air-hud")
					.children(
						stat("time", "Time"),
						stat("route", "Mail"),
						stat("score", "Score"),
						stat("streak", "Chain"),
					)
			: h.div.class("air-card").children(
					h.div.class("air-stripe"),
					Heading(h, { level: 2, variant: "display", inheritsColor: true })
						.attr("aria-live", "polite")
						.children(
							ready
								? "Maple Air"
								: paused
									? "Flight paused"
									: phase === "won"
										? "All delivered!"
										: "Time's up!",
						),
					ready
						? h.p("Follow the gold hoops to each parcel. Make five deliveries in 30 seconds.")
						: h.div
								.class("air-results")
								.children(
									stat("route", "Delivered"),
									stat("score", "Score"),
									stat("record", "Best"),
								),
					Pressable(h, { className: "air-primary" })
						.attr("data-air", "launch")
						.on("click", action("playing"))
						.children(
							Icon(h, "PaperPlaneIcon"),
							ready ? "Take off" : paused ? "Resume flight" : "Fly again",
						),
					h.div
						.class("air-help")
						.children(
							ready || paused
								? "Arrow keys, WASD or tap to steer"
								: "Chain quick pickups for up to 5× points",
						),
				),
		playing ? h.div.class("air-points").attr("data-air", "points") : null,
		playing ? h.div.class("air-next").attr("data-air", "next") : null,
		playing
			? h.div
					.class("air-stop")
					.attr("aria-live", "polite")
					.children(Icon(h, "PaperPlaneIcon"), instrument("destination"))
			: null,
	)
}
