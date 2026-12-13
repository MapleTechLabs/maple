// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component, Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Effect } from "effect"
import { animate, TRACKS_ATTRIBUTE } from "../../service-map/map/particles"
import { styleText } from "../style-text"

// The particle canvas (Effect UI), as `service-map/map/particles`, which keeps the animation: one
// canvas, one rAF loop, the edges it animates read from `data-tracks`.

/** Runs the canvas's animation for as long as it is mounted. */
export const AnimateParticles = Mount.make("AnimateParticles", {}, (canvas: HTMLElement) =>
	Effect.acquireRelease(
		Effect.sync(() => (canvas instanceof HTMLCanvasElement ? animate(canvas) : () => {})),
		(release) => Effect.sync(release),
	).pipe(Effect.andThen(Effect.never), Effect.scoped, Effect.as(Component.noop)),
)

/** The particle canvas below the renderer, so pulses pass behind labels and cards; `tracks` is the serialized edge geometry. */
export const ParticleCanvas = <M>(h: Html.H<M>, tracks: string) =>
	h.canvas
		.attrs({
			class: "pointer-events-none absolute inset-0 h-full w-full",
			style: styleText({ "z-index": "3", color: "var(--foreground)" }),
			[TRACKS_ATTRIBUTE]: tracks,
		})
		.onMount(AnimateParticles())
