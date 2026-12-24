import { Number as Num } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"

/**
 * Brings a `DotArt` picture to life: light drifts slowly across it, and the dots thin out under the
 * cursor and close again behind it. The canvas holds one pixel per dot and takes the picture's own
 * classes, so the same CSS sizes it and cuts the dots round. The still picture stays in place for
 * touch screens, reduced motion and browsers without WebGL2.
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
	float tone = texelFetch(tones, dot, 0).r;
	vec2 at = vec2(dot);

	float light = noise(at / 46.0 - time * vec2(0.22, 0.05)) * 0.65 + noise(at / 17.0 - time * vec2(0.34, -0.08)) * 0.35;
	tone *= 1.0 + (light - 0.5) * 1.1;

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

const start = (still: HTMLImageElement, tones: HTMLImageElement, ink: ReadonlyArray<number>) => {
	const canvas = document.createElement("canvas")
	canvas.width = tones.naturalWidth
	canvas.height = tones.naturalHeight
	const gl = canvas.getContext("webgl2", { antialias: false, depth: false })
	const program = gl ? compile(gl) : undefined
	if (!gl || !program) return
	canvas.className = still.className
	canvas.style.cssText = still.style.cssText
	canvas.setAttribute("aria-hidden", "true")

	gl.useProgram(program)
	gl.bindTexture(gl.TEXTURE_2D, gl.createTexture())
	gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE)
	gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, tones)
	gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST)
	gl.uniform3f(gl.getUniformLocation(program, "ink"), ink[0] ?? 0, ink[1] ?? 0, ink[2] ?? 0)
	const uniforms = {
		time: gl.getUniformLocation(program, "time"),
		radius: gl.getUniformLocation(program, "radius"),
		trail: gl.getUniformLocation(program, "trail"),
	}

	// Positions are in dots. The head eases after the pointer; the rest is where it has been.
	const pointer = { x: 0, y: 0, over: false, seen: false }
	let trail: Array<{ x: number; y: number; weight: number }> = []
	const trailData = new Float32Array(Num.multiply(TRAIL, 3))
	let presence = 0
	let time = 0
	let last = 0
	let queued = 0
	let onScreen = false

	const draw = (now: number) => {
		queued = requestAnimationFrame(draw)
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

		gl.viewport(0, 0, canvas.width, canvas.height)
		gl.uniform1f(uniforms.time, time)
		gl.uniform1f(uniforms.radius, toDots(RADIUS, 0, canvas.clientWidth, canvas.width))
		gl.uniform3fv(uniforms.trail, trailData)
		gl.drawArrays(gl.TRIANGLES, 0, 3)
	}

	const stopping = new AbortController()
	const { signal } = stopping
	addEventListener(
		"pointermove",
		(event) => {
			if (!onScreen) return
			const box = canvas.getBoundingClientRect()
			pointer.x = toDots(event.clientX, box.left, box.width, canvas.width)
			pointer.y = toDots(event.clientY, box.top, box.height, canvas.height)
			pointer.over =
				Num.between(event.clientX, { minimum: box.left, maximum: box.right }) &&
				Num.between(event.clientY, { minimum: box.top, maximum: box.bottom })
			pointer.seen ||= pointer.over
		},
		{ passive: true, signal },
	)
	document.documentElement.addEventListener("pointerleave", () => (pointer.over = false), { signal })

	const screen = new IntersectionObserver((entries) => {
		onScreen = entries.at(-1)?.isIntersecting ?? false
		cancelAnimationFrame(queued)
		if (onScreen) queued = requestAnimationFrame(draw)
	})
	const stop = () => {
		stopping.abort()
		screen.disconnect()
		cancelAnimationFrame(queued)
		canvas.remove()
		still.style.visibility = ""
	}
	canvas.addEventListener("webglcontextlost", stop, { signal })
	matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", stop, { signal })

	still.after(canvas)
	still.style.visibility = "hidden"
	draw(performance.now())
	cancelAnimationFrame(queued)
	screen.observe(canvas)
}

/** Loads a picture's tones once it is near the screen, then swaps the live canvas in. */
export const enliven = (still: HTMLImageElement) => {
	const { tone, ink } = still.dataset
	if (!tone || !ink) return
	if (!matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches)
		return
	const near = new IntersectionObserver(
		(entries) => {
			if (!entries.some((entry) => entry.isIntersecting)) return
			near.disconnect()
			const tones = new Image()
			tones.addEventListener("load", () => start(still, tones, ink.split(" ").map(Number)), {
				once: true,
			})
			tones.src = tone
		},
		{ rootMargin: "300px" },
	)
	near.observe(still)
}
