import { Number as Num } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"

/**
 * Prints a `DotArt` plate as dots into a canvas with one pixel per dot, sized to the box the page
 * gives it. With a mouse the picture is alive: light drifts slowly across it, and the dots thin out
 * under the cursor and close again behind it. Touch screens and reduced motion get one still print;
 * without WebGL2 the plate stays as it is.
 */

const TRAIL = 16
/** Reach of the cursor, in CSS pixels. */
const RADIUS = 150
/** Dots the cursor travels between two points of its trail. */
const SPACING = 6
/** The drift alone is slow enough to draw at this pace; the cursor gets every frame. */
const IDLE_FRAME_MS = 40

const VERTEX = `#version 300 es
void main() {
	vec2 corner = vec2(gl_VertexID == 1 ? 3.0 : -1.0, gl_VertexID == 2 ? 3.0 : -1.0);
	gl_Position = vec4(corner, 0.0, 1.0);
}`

const FRAGMENT = `#version 300 es
precision highp float;
uniform sampler2D tones;
uniform vec3 ink;
uniform float time;
uniform float drift;
uniform float radius;
uniform vec3 trail[${TRAIL}];
out vec4 color;

float hash(vec2 p) {
	vec3 q = fract(p.xyx * vec3(0.1031, 0.1030, 0.0973));
	q += dot(q, q.yzx + 33.33);
	return fract((q.x + q.y) * q.z);
}
float noise(vec2 p) {
	vec2 cell = floor(p);
	vec2 f = smoothstep(0.0, 1.0, fract(p));
	return mix(
		mix(hash(cell), hash(cell + vec2(1, 0)), f.x),
		mix(hash(cell + vec2(0, 1)), hash(cell + vec2(1, 1)), f.x),
		f.y
	);
}
// The 4x4 ordered matrix the still picture is printed with, built from its 2x2 base.
float base(ivec2 p) {
	return float((p.x ^ p.y) * 2 + p.y);
}
float threshold(ivec2 p) {
	return (base(p & 1) * 4.0 + base((p >> 1) & 1) + 0.5) / 16.0;
}

void main() {
	ivec2 size = textureSize(tones, 0);
	ivec2 dot = ivec2(int(gl_FragCoord.x), size.y - 1 - int(gl_FragCoord.y));
	float tone = texelFetch(tones, dot, 0).a;
	vec2 at = vec2(dot);

	float light = noise(at / 70.0 - time * vec2(0.22, 0.05)) * 0.65 + noise(at / 26.0 - time * vec2(0.34, -0.08)) * 0.35;
	tone *= 1.0 + (light - 0.5) * drift;

	float touch = 0.0;
	for (int i = 0; i < ${TRAIL}; i++) {
		float reach = radius * mix(0.5, 1.0, trail[i].z);
		touch = max(touch, trail[i].z * (1.0 - smoothstep(0.2 * reach, reach, distance(at, trail[i].xy))));
	}
	tone *= 1.0 - 0.95 * touch;

	color = tone > threshold(dot) ? vec4(ink / 255.0, 1.0) : vec4(0.0);
}`

const compile = (gl: WebGL2RenderingContext) => {
	const program = gl.createProgram()
	for (const [type, source] of [
		[gl.VERTEX_SHADER, VERTEX],
		[gl.FRAGMENT_SHADER, FRAGMENT],
	] as const) {
		const shader = gl.createShader(type)
		if (!shader) return undefined
		gl.shaderSource(shader, source)
		gl.compileShader(shader)
		gl.attachShader(program, shader)
	}
	gl.linkProgram(program)
	return gl.getProgramParameter(program, gl.LINK_STATUS) ? program : undefined
}

/** `from` moved toward `to`, most of the way in `pace` seconds whatever the frame rate. */
const approach = (from: number, to: number, seconds: number, pace: number) =>
	Num.sum(to, Num.multiply(Num.subtract(from, to), Math.exp(Num.divideUnsafe(-seconds, pace))))

/** Where a pointer coordinate falls along a box, in dots. */
const toDots = (at: number, edge: number, size: number, dots: number) =>
	Num.multiply(Num.divideUnsafe(Num.subtract(at, edge), nonZeroOr(size, 1)), dots)

/** The plate as the box shows it, at one pixel per dot: `object-fit: cover`, then `object-position`. */
const crop = (box: HTMLElement, plate: HTMLImageElement, cols: number, rows: number) => {
	const canvas = new OffscreenCanvas(cols, rows)
	const context = canvas.getContext("2d")
	if (!context) return undefined
	const scale = Num.max(
		Num.divideUnsafe(cols, nonZeroOr(plate.naturalWidth, 1)),
		Num.divideUnsafe(rows, nonZeroOr(plate.naturalHeight, 1)),
	)
	const width = Num.multiply(plate.naturalWidth, scale)
	const height = Num.multiply(plate.naturalHeight, scale)
	const [x = 50, y = 50] = getComputedStyle(box).objectPosition.split(" ").map(Number.parseFloat)
	context.imageSmoothingQuality = "high"
	context.drawImage(
		plate,
		Num.multiply(Num.subtract(cols, width), Num.divideUnsafe(x, 100)),
		Num.multiply(Num.subtract(rows, height), Num.divideUnsafe(y, 100)),
		width,
		height,
	)
	return canvas
}

const start = (box: HTMLElement, plate: HTMLImageElement, ink: ReadonlyArray<number>, alive: boolean) => {
	const canvas = document.createElement("canvas")
	const gl = canvas.getContext("webgl2", { antialias: false, depth: false, preserveDrawingBuffer: !alive })
	const program = gl ? compile(gl) : undefined
	if (!gl || !program) return undefined

	gl.useProgram(program)
	gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
	gl.uniform3f(gl.getUniformLocation(program, "ink"), ink[0] ?? 0, ink[1] ?? 0, ink[2] ?? 0)
	gl.uniform1f(gl.getUniformLocation(program, "drift"), alive ? 1 : 0)
	const uniforms = {
		time: gl.getUniformLocation(program, "time"),
		radius: gl.getUniformLocation(program, "radius"),
		trail: gl.getUniformLocation(program, "trail"),
	}

	// Positions are in dots. The head eases after the pointer; the rest is where it has been.
	const pointer = { x: 0, y: 0, over: false, seen: false }
	const cursor = { x: 0, y: 0, inPage: false }
	let trail: Array<{ x: number; y: number; weight: number }> = []
	const trailData = new Float32Array(Num.multiply(TRAIL, 3))
	let presence = 0
	let time = 0
	let last = 0
	let queued = 0

	const print = () => {
		gl.uniform1f(uniforms.time, time)
		gl.uniform1f(uniforms.radius, toDots(RADIUS, 0, canvas.clientWidth, canvas.width))
		gl.uniform3fv(uniforms.trail, trailData)
		gl.drawArrays(gl.TRIANGLES, 0, 3)
	}

	/** Fits the grid to the box and prints at once, so a resize never shows an empty canvas. */
	const fit = () => {
		const pitch = nonZeroOr(Number.parseFloat(getComputedStyle(box).getPropertyValue("--dot")), 2)
		const cols = Math.ceil(Num.divideUnsafe(box.clientWidth, pitch))
		const rows = Math.ceil(Num.divideUnsafe(box.clientHeight, pitch))
		const tones = cols > 0 && rows > 0 ? crop(box, plate, cols, rows) : undefined
		if (!tones) return
		canvas.width = cols
		canvas.height = rows
		canvas.style.width = `${Num.multiply(cols, pitch)}px`
		canvas.style.height = `${Num.multiply(rows, pitch)}px`
		gl.viewport(0, 0, cols, rows)
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tones)
		print()
	}

	/** Read on every frame, because scrolling moves the picture under a cursor that stands still. */
	const locate = () => {
		const { left, right, top, bottom, width, height } = canvas.getBoundingClientRect()
		pointer.over =
			cursor.inPage &&
			Num.between(cursor.x, { minimum: left, maximum: right }) &&
			Num.between(cursor.y, { minimum: top, maximum: bottom })
		if (!pointer.over) return
		pointer.x = toDots(cursor.x, left, width, canvas.width)
		pointer.y = toDots(cursor.y, top, height, canvas.height)
		pointer.seen = true
	}

	const draw = (now: number) => {
		queued = requestAnimationFrame(draw)
		locate()
		const engaged = pointer.over || presence > 0.01
		const elapsed = Num.subtract(now, last)
		if (!engaged && elapsed < IDLE_FRAME_MS) return
		const seconds = Num.min(0.05, Num.divideUnsafe(elapsed, 1000))
		last = now
		time = Num.sum(time, seconds)

		presence = pointer.over ? approach(presence, 1, seconds, 0.12) : approach(presence, 0, seconds, 0.35)
		if (pointer.seen) {
			const head = trail.at(0)
			const x = head === undefined ? pointer.x : approach(head.x, pointer.x, seconds, 0.06)
			const y = head === undefined ? pointer.y : approach(head.y, pointer.y, seconds, 0.06)
			// The first point follows the cursor; it leaves a copy behind each time it has gone far enough.
			const laid = trail.at(1)
			const leave =
				laid === undefined || Math.hypot(Num.subtract(x, laid.x), Num.subtract(y, laid.y)) > SPACING
			const past = (leave ? trail : trail.slice(1)).map((point) => ({
				...point,
				weight: approach(point.weight, 0, seconds, 0.6),
			}))
			trail = [{ x, y, weight: presence }, ...past].slice(0, TRAIL)
		}
		trailData.fill(0)
		trail.forEach((point, i) => trailData.set([point.x, point.y, point.weight], Num.multiply(i, 3)))

		print()
	}

	const stopping = new AbortController()
	const { signal } = stopping
	if (alive) {
		addEventListener(
			"pointermove",
			(event) => {
				cursor.x = event.clientX
				cursor.y = event.clientY
				cursor.inPage = true
			},
			{ passive: true, signal },
		)
		document.documentElement.addEventListener("pointerleave", () => (cursor.inPage = false), { signal })
	}

	const screen = new IntersectionObserver((entries) => {
		cancelAnimationFrame(queued)
		if (alive && entries.at(-1)?.isIntersecting) queued = requestAnimationFrame(draw)
	})
	const resized = new ResizeObserver(fit)
	const stop = () => {
		stopping.abort()
		screen.disconnect()
		resized.disconnect()
		cancelAnimationFrame(queued)
		canvas.remove()
	}
	canvas.addEventListener("webglcontextlost", stop, { signal })
	// A `<picture>` swaps its file at a breakpoint.
	plate.addEventListener("load", fit, { signal })

	box.append(canvas)
	fit()
	screen.observe(box)
	resized.observe(box)
	return stop
}

/** Prints the picture once its plate has loaded. */
export const printDots = (box: HTMLElement) => {
	const plate = box.querySelector("img")
	const { ink } = box.dataset
	if (!plate || !ink) return
	const motion = matchMedia(
		"(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
	)
	const begin = () => start(box, plate, ink.split(" ").map(Number), motion.matches)
	const ready = () => {
		let stop = begin()
		motion.addEventListener("change", () => {
			stop?.()
			stop = begin()
		})
	}
	if (plate.complete && plate.naturalWidth > 0) ready()
	else plate.addEventListener("load", ready, { once: true })
}
