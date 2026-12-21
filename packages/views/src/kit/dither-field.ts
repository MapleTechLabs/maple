import { tokenFallback } from "@maple/ui/lib/colors"
import { Number as Num, Array as Arr, String as Str } from "effect"
// The onboarding backdrop: square pixels lit in the primary colour through an 8x8 ordered dither,
// spreading from the bottom-left corner. `data-reach` on the canvas sets how far (it grows per step),
// slow waves move its edge, and reduced motion keeps it still.

const BAYER_8 = Arr.map(
	[
		0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52,
		20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13,
		45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21,
	],
	(rank) => Num.divideUnsafe(Num.sum(rank, 0.5), 64),
)

/** On screen each cell is 8 CSS px holding a 4 px square; the canvas stores it as 2x2 pixels, one lit. */
const CELL = 8
const FRAME_MS = 66
/** Above the dither threshold by this much a pixel takes the full colour, below it the dimmer shade. */
const BRIGHT_MARGIN = 0.45

/** The field's height at a point of the unit square (y grows down) at `seconds`, before dithering. */
export const fieldAt = (x: number, y: number, seconds: number, reach: number): number => {
	const dx = Num.subtract(x, 0.08)
	const dy = Num.multiply(Num.subtract(y, 1.02), 1.1)
	const falloff = Num.subtract(
		1,
		Num.divideUnsafe(Math.sqrt(Num.sum(Num.multiply(dx, dx), Num.multiply(dy, dy))), reach),
	)
	const waves = Num.sum(
		Num.sum(
			Num.multiply(
				0.16,
				Math.sin(
					Num.subtract(
						Num.sum(Num.multiply(x, 4.2), Num.multiply(y, 2.6)),
						Num.multiply(seconds, 0.35),
					),
				),
			),
			Num.multiply(
				0.1,
				Math.sin(
					Num.sum(
						Num.subtract(Num.multiply(x, 7.5), Num.multiply(y, 5.2)),
						Num.multiply(seconds, 0.27),
					),
				),
			),
		),
		Num.multiply(
			0.07,
			Math.sin(Num.subtract(Num.multiply(Num.sum(x, y), 11), Num.multiply(seconds, 0.5))),
		),
	)
	return Num.sum(falloff, waves)
}

/** 0 unlit, 1 dim, 2 bright: one cell of the dithered field. */
export const ditherLevel = (column: number, row: number, value: number): 0 | 1 | 2 => {
	const threshold =
		BAYER_8[Num.sum(Num.multiply(Num.remainder(row, 8), 8), Num.remainder(column, 8))] ?? 0.5
	if (value <= threshold) return 0
	return value > Num.sum(threshold, BRIGHT_MARGIN) ? 2 : 1
}

const readReach = (canvas: HTMLCanvasElement): number => {
	const parsed = Number.parseFloat(canvas.dataset.reach ?? "")
	return Number.isFinite(parsed) ? parsed : 0.55
}

/**
 * Starts drawing into `canvas`; the returned function stops it. The frame loop only runs while
 * there is something to move: a resize, a new `data-reach` or (with motion allowed) the waves.
 */
export const startDitherField = (canvas: HTMLCanvasElement): (() => void) => {
	const context = canvas.getContext("2d")
	if (context === null) return () => undefined
	const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)")
	const color =
		Str.trim(getComputedStyle(canvas).getPropertyValue("--primary")) || tokenFallback("--primary")
	const state = { frame: 0, last: 0, seconds: 0, reach: readReach(canvas), width: 0, height: 0 }

	// The canvas is drawn at cell resolution and scaled up without smoothing: a few thousand pixels a
	// frame instead of a full-screen retina bitmap. Its box is a whole number of cells, clipped by the parent.
	canvas.style.imageRendering = "pixelated"
	const parent = canvas.parentElement ?? canvas

	const resize = () => {
		state.width = parent.clientWidth
		state.height = parent.clientHeight
		const columns = Math.ceil(Num.divideUnsafe(state.width, CELL))
		const rows = Math.ceil(Num.divideUnsafe(state.height, CELL))
		canvas.width = Num.multiply(columns, 2)
		canvas.height = Num.multiply(rows, 2)
		canvas.style.width = `${Num.multiply(columns, CELL)}px`
		canvas.style.height = `${Num.multiply(rows, CELL)}px`
	}

	const draw = () => {
		const columns = Num.divideUnsafe(canvas.width, 2)
		const rows = Num.divideUnsafe(canvas.height, 2)
		context.clearRect(0, 0, canvas.width, canvas.height)
		context.fillStyle = color
		Array.from({ length: rows }, (_, row) =>
			Array.from({ length: columns }, (_, column) => {
				const level = ditherLevel(
					column,
					row,
					fieldAt(
						Num.divideUnsafe(column, columns),
						Num.divideUnsafe(row, rows),
						state.seconds,
						state.reach,
					),
				)
				if (level === 0) return
				context.globalAlpha = level === 2 ? 1 : 0.55
				context.fillRect(Num.multiply(column, 2), Num.multiply(row, 2), 1, 1)
			}),
		)
		context.globalAlpha = 1
	}

	const tick = (now: number) => {
		state.frame = 0
		// A hidden canvas (the preview column on a phone) has nothing to draw until it is shown.
		if (state.width === 0 || state.height === 0) return
		const target = readReach(canvas)
		if (reducedMotion.matches) {
			state.reach = target
			draw()
			return
		}
		const isSettled = Math.abs(Num.subtract(target, state.reach)) < 0.002
		if (Num.subtract(now, state.last) >= FRAME_MS) {
			// Time spent in a background tab is not counted, so the waves pick up where they left.
			const elapsed =
				state.last === 0 || document.hidden
					? 0
					: Num.ReducerMin.combine(Num.subtract(now, state.last), 200)
			state.last = now
			state.reach = isSettled
				? target
				: Num.sum(state.reach, Num.multiply(Num.subtract(target, state.reach), 0.08))
			state.seconds = Num.sum(state.seconds, Num.divideUnsafe(elapsed, 1000))
			draw()
		}
		state.frame = requestAnimationFrame(tick)
	}

	const run = () => {
		if (reducedMotion.matches) {
			cancelAnimationFrame(state.frame)
			state.frame = 0
			state.reach = readReach(canvas)
			if (state.width > 0 && state.height > 0) draw()
			return
		}
		if (state.frame === 0) state.frame = requestAnimationFrame(tick)
	}

	const onMotionChange = () => {
		run()
	}
	reducedMotion.addEventListener("change", onMotionChange)

	const resizes = new ResizeObserver(() => {
		resize()
		if (state.width > 0) draw()
		run()
	})
	const reaches = new MutationObserver(run)
	resizes.observe(parent)
	reaches.observe(canvas, { attributes: true, attributeFilter: ["data-reach"] })
	resize()
	run()
	return () => {
		cancelAnimationFrame(state.frame)
		reducedMotion.removeEventListener("change", onMotionChange)
		resizes.disconnect()
		reaches.disconnect()
	}
}
