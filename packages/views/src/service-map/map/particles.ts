import { floatingRemainder } from "@maple/math"
import { Number as Num, Option, Schema, Array as Arr, String as Str } from "effect"
import { tokenProperty } from "../../charts/theme-colors"
import { VIEWPORT_ATTRIBUTE } from "../xyflow/attach"
import {
	compileTracks,
	PACKET_SPEED,
	TAIL_OFFSET,
	type EdgeParticleSpec,
	type PathCache,
	type Track,
} from "./particle-tracks"
import { nonZeroOr } from "@maple/ui/lib/number"

// The particle canvas: one canvas, one rAF loop, a global particle budget. The edges
// it animates arrive as `data-tracks` (the view's serialized geometry); the camera is read
// from the renderer the canvas sits beside.

export const TRACKS_ATTRIBUTE = "data-tracks"

const decodeSpecs = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Array(
			Schema.Struct({
				id: Schema.String,
				path: Schema.String,
				sourceColor: Schema.String,
				callsPerSecond: Schema.Number,
			}),
		),
	),
)

type Camera = { x: number; y: number; zoom: number }

interface CameraReaderState {
	leaf: Element | null
	raw: string | null
	camera: Camera
}

/**
 * The renderer's camera (`readViewport`) without a per-frame DOM query: the leaf is looked up
 * again only once detached, and its attribute parsed only when it changed.
 */
const cameraReader = (canvas: HTMLCanvasElement) => {
	const state: CameraReaderState = {
		leaf: null,
		raw: null,
		camera: { x: 0, y: 0, zoom: 1 },
	}
	return (): Camera => {
		if (state.leaf === null || !state.leaf.isConnected)
			state.leaf =
				canvas.parentElement?.querySelector(".react-flow__renderer .react-flow__viewport-portal") ??
				null
		const raw = state.leaf?.getAttribute(VIEWPORT_ATTRIBUTE) ?? null
		if (raw !== state.raw) {
			state.raw = raw
			const parts = Arr.map(Str.split(",")(raw ?? ""), Number)
			const [x, y, zoom] = parts
			if (
				parts.length === 3 &&
				x !== undefined &&
				y !== undefined &&
				zoom !== undefined &&
				Arr.every(parts, Number.isFinite)
			)
				state.camera = { x, y, zoom }
		}
		return state.camera
	}
}

/** Fade packets into the shaft before each marker. Apply only to the narrow
 * horizontal leads so the same mask works for forward and returning routes. */
const terminalFade = (ctx: CanvasRenderingContext2D) => {
	const fade = ctx.createLinearGradient(7, 0, 16, 0)
	fade.addColorStop(0, "black")
	fade.addColorStop(1, "transparent")
	return fade
}

const drawFrame = (
	ctx: CanvasRenderingContext2D,
	canvas: HTMLCanvasElement,
	fade: CanvasGradient,
	tracks: ReadonlyArray<Track>,
	camera: { x: number; y: number; zoom: number },
	size: { cssW: number; cssH: number; dpr: number },
	elapsed: number,
): boolean => {
	ctx.setTransform(1, 0, 0, 1, 0, 0)
	ctx.clearRect(0, 0, canvas.width, canvas.height)
	if (tracks.length === 0) return false
	const { x: tx, y: ty, zoom } = camera
	const { dpr } = size
	ctx.setTransform(
		Num.multiply(zoom, dpr),
		0,
		0,
		Num.multiply(zoom, dpr),
		Num.multiply(tx, dpr),
		Num.multiply(ty, dpr),
	)
	const margin = 40
	const left = Num.subtract(Num.divideUnsafe(-tx, zoom), margin)
	const top = Num.subtract(Num.divideUnsafe(-ty, zoom), margin)
	const right = Num.sum(Num.sum(left, Num.divideUnsafe(size.cssW, zoom)), Num.multiply(margin, 2))
	const bottom = Num.sum(Num.sum(top, Num.divideUnsafe(size.cssH, zoom)), Num.multiply(margin, 2))
	const visible = (track: Track) =>
		!(track.maxX < left || track.minX > right || track.maxY < top || track.minY > bottom)
	let painted = false
	ctx.lineCap = "round"
	for (const track of tracks) {
		track.phase = floatingRemainder(
			Num.sum(track.phase, Num.divideUnsafe(Num.multiply(elapsed, PACKET_SPEED), track.spacing)),
			1,
		)
		if (!visible(track)) continue
		// A dimmer, narrower tail follows the head through each corner.
		const offset = Num.multiply(-track.phase, track.spacing)
		ctx.strokeStyle = track.sourceColor
		ctx.globalAlpha = 0.82
		ctx.lineWidth = 2.5
		ctx.setLineDash(track.tail)
		ctx.lineDashOffset = Num.sum(offset, TAIL_OFFSET)
		ctx.stroke(track.line)
		ctx.setLineDash(track.dash)
		ctx.lineDashOffset = offset
		// A soft rim on the moving tip only, omitted at overview scale.
		if (zoom >= 0.8) {
			ctx.globalAlpha = 0.19
			ctx.lineWidth = 7
			ctx.stroke(track.line)
		}
		ctx.strokeStyle = track.headColor
		ctx.globalAlpha = 1
		ctx.lineWidth = 3.5
		ctx.stroke(track.line)
		painted = true
	}
	if (!painted) return false
	ctx.globalCompositeOperation = "destination-out"
	ctx.fillStyle = fade
	const scale = Num.multiply(zoom, dpr)
	for (const track of tracks) {
		if (!visible(track)) continue
		const { start, end } = track
		ctx.setTransform(
			scale,
			0,
			0,
			scale,
			Num.sum(Num.multiply(start.x, scale), Num.multiply(tx, dpr)),
			Num.sum(Num.multiply(start.y, scale), Num.multiply(ty, dpr)),
		)
		ctx.fillRect(-4, -4.5, 20, 9)
		ctx.setTransform(
			-scale,
			0,
			0,
			scale,
			Num.sum(Num.multiply(end.x, scale), Num.multiply(tx, dpr)),
			Num.sum(Num.multiply(end.y, scale), Num.multiply(ty, dpr)),
		)
		ctx.fillRect(-4, -4.5, 20, 9)
	}
	ctx.globalCompositeOperation = "source-over"
	return true
}

/** Starts the rAF loop; recompiles tracks when `data-tracks` changes; stops on unmount. */
export const animate = (canvas: HTMLCanvasElement) => {
	const ctx = canvas.getContext("2d")
	if (ctx === null) return () => {}
	const readCamera = cameraReader(canvas)
	const fade = terminalFade(ctx)
	const pathCache: PathCache = new Map()
	const size = { cssW: 0, cssH: 0, dpr: 1 }
	const resize = () => {
		size.dpr = Num.ReducerMin.combine(2, nonZeroOr(window.devicePixelRatio, 1))
		size.cssW = canvas.clientWidth
		size.cssH = canvas.clientHeight
		const width = Num.ReducerMax.combine(1, Num.round(Num.multiply(size.cssW, size.dpr), 0))
		const height = Num.ReducerMax.combine(1, Num.round(Num.multiply(size.cssH, size.dpr), 0))
		if (canvas.width !== width) canvas.width = width
		if (canvas.height !== height) canvas.height = height
	}
	const compile = (tracks: ReadonlyArray<Track>): ReadonlyArray<Track> => {
		const specs: ReadonlyArray<EdgeParticleSpec> = Option.getOrElse(
			decodeSpecs(canvas.getAttribute(TRACKS_ATTRIBUTE) ?? "[]"),
			() => [],
		)
		// Health and database colors can be CSS variables. Resolve them only when
		// the graph or theme changes, keeping DOM reads out of the animation loop.
		const style = getComputedStyle(canvas)
		const foreground = style.color
		return compileTracks(
			Arr.map(specs, (spec) => {
				const property = tokenProperty(spec.sourceColor)
				if (property === undefined) return spec
				const color = Str.trim(style.getPropertyValue(property))
				return { ...spec, sourceColor: color === "" ? foreground : color }
			}),
			pathCache,
			new Map(Arr.map(tracks, (track) => [track.id, track.phase] as const)),
			foreground,
		)
	}
	// `painted`: an empty map clears once, then idles instead of clearing a blank canvas every frame.
	const state = { tracks: compile([]), raf: 0, painted: true, last: 0 }
	const retrack = new MutationObserver(() => {
		state.tracks = compile(state.tracks)
	})
	retrack.observe(canvas, { attributes: true, attributeFilter: [TRACKS_ATTRIBUTE] })
	retrack.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] })
	const observer = new ResizeObserver(resize)
	observer.observe(canvas)
	resize()
	const loop = (now: number) => {
		state.raf = requestAnimationFrame(loop)
		if (state.tracks.length === 0 && !state.painted) return
		const elapsed = Num.ReducerMin.combine(0.1, Num.divideUnsafe(Num.subtract(now, state.last), 1000))
		state.last = now
		state.painted = drawFrame(ctx, canvas, fade, state.tracks, readCamera(), size, elapsed)
	}
	state.raf = requestAnimationFrame(loop)
	return () => {
		cancelAnimationFrame(state.raf)
		observer.disconnect()
		retrack.disconnect()
	}
}
