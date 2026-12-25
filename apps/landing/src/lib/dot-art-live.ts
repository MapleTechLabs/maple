import { Number as Num } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"

/**
 * Prints a `DotArt` plate as dots into a canvas with one pixel per dot, sized to the box the page
 * gives it. With a mouse the picture is alive, drawn with WebGL2: light drifts slowly across it, and
 * the dots thin out under the cursor and close again behind it. Touch screens, reduced motion and
 * browsers without WebGL2 get one still print on a plain canvas, which costs nothing once it is made.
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
	tone *= 1.0 + (light - 0.5);

	float touch = 0.0;
	for (int i = 0; i < ${TRAIL}; i++) {
		float reach = radius * mix(0.5, 1.0, trail[i].z);
		touch = max(touch, trail[i].z * (1.0 - smoothstep(0.2 * reach, reach, distance(at, trail[i].xy))));
	}
	tone *= 1.0 - 0.95 * touch;

	color = tone > threshold(dot) ? vec4(ink / 255.0, 1.0) : vec4(0.0);
}`

const compile = (gl: WebGL2RenderingContext) => {
	// Some browsers return null here once the context is lost.
	const program = gl.createProgram()
	if (!(program instanceof WebGLProgram)) return undefined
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
	const canvas = document.createElement("canvas")
	canvas.width = cols
	canvas.height = rows
	// The still print reads it back, which is slow from the GPU.
	const context = canvas.getContext("2d", { willReadFrequently: true })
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

/**
 * Sizes the canvas to the box, one pixel per dot, and returns the plate cropped to it. The pitch is
 * a whole number of device pixels, or neighbouring dots would come out at different sizes. Nothing
 * comes back while the box is hidden, when the grid is the one already printed, or when the file
 * `<picture>` swapped in failed to load.
 */
const lay = (box: HTMLElement, plate: HTMLImageElement, canvas: HTMLCanvasElement) => {
	const wanted = nonZeroOr(Number.parseFloat(getComputedStyle(box).getPropertyValue("--dot")), 2)
	const density = nonZeroOr(devicePixelRatio, 1)
	const pitch = Num.divideUnsafe(Num.max(1, Num.round(Num.multiply(wanted, density), 0)), density)
	const cols = Math.ceil(Num.divideUnsafe(box.clientWidth, pitch))
	const rows = Math.ceil(Num.divideUnsafe(box.clientHeight, pitch))
	const grid = `${cols} ${rows} ${pitch} ${plate.currentSrc}`
	if (cols === 0 || rows === 0 || plate.naturalWidth === 0 || canvas.dataset.grid === grid) return undefined
	const tones = crop(box, plate, cols, rows)
	if (!tones) return undefined
	canvas.dataset.grid = grid
	canvas.width = cols
	canvas.height = rows
	canvas.style.width = `${Num.multiply(cols, pitch)}px`
	canvas.style.height = `${Num.multiply(rows, pitch)}px`
	canvas.style.maskSize = `${pitch}px ${pitch}px`
	return tones
}

/** Lays the canvas over the plate, and prints again when the box resizes or `<picture>` swaps files. */
const mount = (box: HTMLElement, plate: HTMLImageElement, canvas: HTMLCanvasElement, fit: () => void) => {
	const resized = new ResizeObserver(fit)
	box.append(canvas)
	fit()
	resized.observe(box)
	plate.addEventListener("load", fit)
	return () => {
		resized.disconnect()
		plate.removeEventListener("load", fit)
		canvas.remove()
	}
}

/** The shader's ordered matrix, by row and column, as opacities out of 255. */
const base = (x: number, y: number) => Num.sum(Num.multiply(x ^ y, 2), y)
const THRESHOLDS = [0, 1, 2, 3].map((y) =>
	[0, 1, 2, 3].map((x) => {
		const step = Num.sum(Num.multiply(base(x & 1, y & 1), 4), base(x >> 1, y >> 1))
		return Num.multiply(Num.divideUnsafe(Num.sum(step, 0.5), 16), 255)
	}),
)

const still = (box: HTMLElement, plate: HTMLImageElement, ink: ReadonlyArray<number>) => {
	const canvas = document.createElement("canvas")
	const context = canvas.getContext("2d")
	if (!context) return undefined
	return mount(box, plate, canvas, () => {
		const tones = lay(box, plate, canvas)?.getContext("2d")
		if (!tones) return
		const { width, height } = canvas
		const print = tones.getImageData(0, 0, width, height)
		// One number per dot, its opacity in the top byte.
		const dots = new Uint32Array(print.data.buffer)
		const solid = new Uint32Array(new Uint8ClampedArray([...ink, 255]).buffer).at(0) ?? 0
		for (const y of Array.from({ length: height }).keys()) {
			const thresholds = THRESHOLDS[y & 3] ?? []
			const start = Num.multiply(y, width)
			dots.subarray(start, Num.sum(start, width)).forEach((dot, x, row) => {
				row[x] = dot >>> 24 > (thresholds[x & 3] ?? 0) ? solid : 0
			})
		}
		context.putImageData(print, 0, 0)
	})
}

const live = (box: HTMLElement, plate: HTMLImageElement, ink: ReadonlyArray<number>) => {
	const canvas = document.createElement("canvas")
	const gl = canvas.getContext("webgl2", { antialias: false, depth: false })
	const program = gl ? compile(gl) : undefined
	if (!gl || !program) return undefined

	gl.useProgram(program)
	gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
	gl.uniform3f(gl.getUniformLocation(program, "ink"), ink[0] ?? 0, ink[1] ?? 0, ink[2] ?? 0)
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

	/** Prints at once, so a resize never shows an empty canvas. */
	const fit = () => {
		const tones = lay(box, plate, canvas)
		if (!tones) return
		gl.viewport(0, 0, canvas.width, canvas.height)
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

	const screen = new IntersectionObserver((entries) => {
		cancelAnimationFrame(queued)
		if (entries.at(-1)?.isIntersecting) queued = requestAnimationFrame(draw)
	})
	const unmount = mount(box, plate, canvas, fit)
	screen.observe(box)
	const stop = () => {
		stopping.abort()
		screen.disconnect()
		cancelAnimationFrame(queued)
		unmount()
	}
	canvas.addEventListener("webglcontextlost", stop, { signal })
	return stop
}

/** Prints the picture once its plate has loaded. */
export const printDots = (box: HTMLElement) => {
	const plate = box.querySelector("img")
	if (!plate || !box.dataset.ink) return
	const ink = box.dataset.ink.split(" ").map(Number)
	const motion = matchMedia(
		"(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)",
	)
	const begin = () => (motion.matches ? live(box, plate, ink) : undefined) ?? still(box, plate, ink)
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
