// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Mount } from "@effect/ui"
import { Effect, Stream } from "effect"
import { startDitherField } from "../ui/dither-field"

// The onboarding backdrop's mount (Effect UI): `../ui/dither-field` drawn into a canvas until it
// unmounts. It reports nothing: `h.canvas.onMount(DrawDitherField())`.

export { ditherLevel, fieldAt } from "../ui/dither-field"

/** Draws the dithered field into the canvas while it lives. */
export const DrawDitherField = Mount.makeStream("DrawDitherField", {}, (canvas: HTMLCanvasElement) =>
	Stream.callback<never>(() =>
		Effect.acquireRelease(
			Effect.sync(() => startDitherField(canvas)),
			(stop) => Effect.sync(stop),
		).pipe(Effect.andThen(Effect.never)),
	),
)
