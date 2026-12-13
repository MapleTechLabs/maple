import { Context, Random, Number as Num, Array as Arr, String as Str } from "effect"
import { nonZeroOr } from "@maple/ui/lib/number"

const liveRandom = Context.get(Context.empty(), Random.Random)
// Pixel-grid maple leaves (the 404 page): they sway down like a pendulum,
// settle into a pile at the bottom and dissolve. The pointer blows wind.

type Rgb = readonly [number, number, number]

interface Leaf {
	id: number
	x: number
	y: number
	z: number
	tumble: boolean
	size: number
	phase: number
	omega: number
	amp: number
	vf: number
	gx: number
	gy: number
	baseRot: number
	rot: number
	rotV: number
	flip: number
	flipV: number
	asx: number
	back: boolean
	pal: readonly Rgb[]
	groundY: number
	resting: boolean
	sy: number
	restRot: number
	age: number
	life: number
	alpha: number
}

interface Bit {
	x: number
	y: number
	vx: number
	vy: number
	life: number
	max: number
	dot: boolean
}

const hex = (h: string): Rgb => [
	Number.parseInt(Str.slice(1, 3)(h), 16),
	Number.parseInt(Str.slice(3, 5)(h), 16),
	Number.parseInt(Str.slice(5, 7)(h), 16),
]

const PALETTES: readonly (readonly Rgb[])[] = Arr.map(
	[
		["#f2c14e", "#e8892c", "#c9412a"],
		["#f0a03c", "#d9542b", "#a8281f"],
		["#e9c46a", "#e9a23b", "#d0702a"],
		["#d8452c", "#b52a22", "#7e1d1a"],
		["#f4d35e", "#f0b73f", "#e07a2e"],
		["#c98b4a", "#a5612f", "#6e3b22"],
	],
	(p) => Arr.map(p, hex),
)
const STEM = hex("#6b4226")
const BG: Rgb = [26, 23, 20]
const FG = "236,230,222"
const CHARS = ["-", "|", "/", "\\"]

const rand = (a: number, b: number) =>
	Num.sum(a, Num.multiply(liveRandom.nextDoubleUnsafe(), Num.subtract(b, a)))
const lerp = (a: number, b: number, t: number) => Num.sum(a, Num.multiply(Num.subtract(b, a), t))

function hash(i: number, j: number, k: number) {
	let n = Math.imul(i, 374761393) ^ Math.imul(j, 668265263) ^ Math.imul(k, 1442695041)
	n = Math.imul(n ^ (n >>> 13), 1274126177)
	return Num.divideUnsafe((n ^ (n >>> 16)) >>> 0, 4294967295)
}

// Maple leaf as a polar shape: five pointy lobes, serrated edges, deep notch at the stem.
const UP = Num.divideUnsafe(-Math.PI, 2)
const LOBES: readonly (readonly [number, number])[] = [
	[UP, 0.76],
	[Num.subtract(UP, 0.95), 0.64],
	[Num.sum(UP, 0.95), 0.64],
	[Num.subtract(UP, 1.9), 0.38],
	[Num.sum(UP, 1.9), 0.38],
]
const RT = new Float32Array(512).map((_, k) => {
	const th = Num.subtract(Num.multiply(Num.multiply(Num.divideUnsafe(k, 512), Math.PI), 2), Math.PI)
	const r = Arr.reduce(LOBES, 0.2, (acc, [a, amp]) => {
		const c = Math.cos(Num.subtract(th, a))
		return c > 0 ? Num.ReducerMax.combine(acc, Num.sum(0.2, Num.multiply(amp, c ** 14))) : acc
	})
	return Num.sum(
		r,
		Num.multiply(
			Num.multiply(0.06, Math.abs(Math.sin(Num.multiply(th, 13))) ** 3),
			Num.divideUnsafe(Num.subtract(r, 0.2), 0.76),
		),
	)
})
const radiusAt = (th: number) =>
	RT[
		Num.ReducerMin.combine(
			511,
			Math.floor(Num.multiply(Num.divideUnsafe(Num.sum(th, Math.PI), Num.multiply(Math.PI, 2)), 512)),
		)
	] ?? 0.2

export interface MapleLeavesOptions {
	/** Fraction of the width (0..1) where most leaves start, to keep them clear of copy on the left. */
	readonly spawnFrom?: number
}

export function mountMapleLeaves(
	canvas: HTMLCanvasElement,
	host: HTMLElement,
	{ spawnFrom = 0 }: MapleLeavesOptions = {},
): () => void {
	const ctx = canvas.getContext("2d")
	if (!ctx) return () => {}
	const speed = matchMedia("(prefers-reduced-motion: reduce)").matches ? 0.35 : 1

	const grid = {
		cell: 10,
		w: 0,
		h: 0,
		floor: 0,
		cols: 0,
		rows: 0,
		color: new Int32Array(0),
		shadow: new Float32Array(0),
		glyph: new Uint8Array(0),
		glyphA: new Float32Array(0),
	}
	const leaves: Leaf[] = []
	const bits: Bit[] = []
	const mouse = { x: -1e4, y: -1e4, vx: 0, vy: 0, last: 0 }
	const state = { nextId: 1, last: performance.now(), raf: 0, visible: true }

	const narrow = () => grid.w < 768
	const maxAirborne = () => (narrow() ? 6 : 16)

	function resize() {
		const r = host.getBoundingClientRect()
		const dpr = Num.ReducerMin.combine(2, nonZeroOr(window.devicePixelRatio, 1))
		grid.w = r.width
		grid.h = r.height
		grid.floor = Num.subtract(grid.h, 18)
		grid.cell = narrow() ? 8 : 10
		canvas.width = Num.round(Num.multiply(grid.w, dpr), 0)
		canvas.height = Num.round(Num.multiply(grid.h, dpr), 0)
		ctx?.setTransform(dpr, 0, 0, dpr, 0, 0)
		grid.cols = Math.ceil(Num.divideUnsafe(grid.w, grid.cell))
		grid.rows = Math.ceil(Num.divideUnsafe(grid.h, grid.cell))
		const n = Num.multiply(grid.cols, grid.rows)
		grid.color = new Int32Array(n)
		grid.shadow = new Float32Array(n)
		grid.glyph = new Uint8Array(n)
		grid.glyphA = new Float32Array(n)
		for (const l of leaves) l.groundY = groundFor(l.z)
	}

	const groundFor = (z: number) =>
		Num.subtract(Num.subtract(grid.floor, Num.multiply(Num.subtract(1, z), 22)), rand(0, 10))
	const spawnX = () =>
		liveRandom.nextDoubleUnsafe() < 0.88
			? rand(Num.multiply(grid.w, spawnFrom), Num.sum(grid.w, 40))
			: rand(-40, Num.multiply(grid.w, spawnFrom))

	function spawn(x: number, y: number, resting = false) {
		const z = liveRandom.nextDoubleUnsafe() ** 0.7
		const big = narrow() ? 0.7 : 1
		const id = state.nextId
		state.nextId = Num.increment(state.nextId)
		const leaf: Leaf = {
			id,
			x,
			y,
			z,
			tumble: liveRandom.nextDoubleUnsafe() < 0.22,
			size: Num.multiply(Num.sum(lerp(28, 62, z), rand(0, lerp(12, 40, z))), big),
			phase: rand(0, Num.multiply(Math.PI, 2)),
			omega: rand(0.75, 1.1),
			amp: rand(34, 64),
			vf: rand(26, 38),
			gx: 0,
			gy: 0,
			baseRot: Num.sum(rand(-0.5, 0.5), liveRandom.nextDoubleUnsafe() < 0.5 ? 0 : Math.PI),
			rot: 0,
			rotV: Num.multiply(rand(0.8, 1.6), liveRandom.nextDoubleUnsafe() < 0.5 ? -1 : 1),
			flip: rand(0, Num.multiply(Math.PI, 2)),
			flipV: rand(1.2, 2.2),
			asx: 1,
			back: false,
			pal:
				PALETTES[Math.floor(Num.multiply(liveRandom.nextDoubleUnsafe(), PALETTES.length))] ??
				PALETTES[0],
			groundY: groundFor(z),
			resting,
			sy: 1,
			restRot: Num.sum(rand(-0.4, 0.4), liveRandom.nextDoubleUnsafe() < 0.5 ? 0 : Math.PI),
			age: 0,
			life: rand(22, 40),
			alpha: 1,
		}
		leaf.rot = leaf.baseRot
		if (resting) {
			leaf.y = leaf.groundY
			leaf.sy = 0.42
			leaf.rot = leaf.restRot
			leaf.age = rand(0, 15)
		}
		leaves.push(leaf)
	}

	const bit = (x: number, y: number, vx: number, vy: number, life: number, dot: boolean) =>
		bits.push({ x, y, vx, vy, life, max: life, dot })

	function liftOff(l: Leaf) {
		l.resting = false
		l.age = 0
		l.baseRot = l.rot
	}

	function local(e: PointerEvent) {
		const r = host.getBoundingClientRect()
		return { x: Num.subtract(e.clientX, r.left), y: Num.subtract(e.clientY, r.top) }
	}

	function onMove(e: PointerEvent) {
		const { x, y } = local(e)
		if (mouse.x > -1e3) {
			mouse.vx = Num.subtract(x, mouse.x)
			mouse.vy = Num.subtract(y, mouse.y)
		}
		mouse.x = x
		mouse.y = y
		const now = performance.now()
		if (Math.hypot(mouse.vx, mouse.vy) > 4 && Num.subtract(now, mouse.last) > 45) {
			mouse.last = now
			bit(
				Num.sum(x, rand(-10, 10)),
				Num.sum(y, rand(-10, 10)),
				Num.multiply(mouse.vx, 2),
				Num.multiply(mouse.vy, 2),
				0.7,
				false,
			)
		}
	}
	function onLeave() {
		mouse.x = mouse.y = -1e4
		mouse.vx = mouse.vy = 0
	}
	function onDown(e: PointerEvent) {
		if (e.target instanceof Element && e.target.closest("a, button, input, [role=button]")) return
		const { x, y } = local(e)
		for (let k = 0; k < 14; k = Num.increment(k)) {
			const a = Num.multiply(Num.multiply(Num.divideUnsafe(k, 14), Math.PI), 2)
			bit(x, y, Num.multiply(Math.cos(a), 90), Num.multiply(Math.sin(a), 90), 0.8, false)
		}
		for (const l of leaves) {
			const dx = Num.subtract(l.x, x)
			const dy = Num.subtract(l.y, y)
			const d = Math.hypot(dx, dy)
			if (d > 220) continue
			const f = Num.multiply(Num.subtract(1, Num.divideUnsafe(d, 220)), 150)
			if (l.resting) liftOff(l)
			l.gx = Num.sum(l.gx, Num.multiply(Num.divideUnsafe(dx, Num.increment(d)), f))
			l.gy = Num.sum(
				l.gy,
				Num.subtract(Num.multiply(Num.divideUnsafe(dy, Num.increment(d)), f), l.resting ? 60 : 30),
			)
		}
	}

	function step(dt: number, t: number) {
		const airborne = Arr.filter(leaves, (l) => !l.resting).length
		if (
			airborne < maxAirborne() &&
			leaves.length < 34 &&
			liveRandom.nextDoubleUnsafe() < Num.multiply(dt, 1.1)
		)
			spawn(spawnX(), -80)

		const wind = Num.sum(6, Num.multiply(Math.sin(Num.multiply(t, 0.07)), 8))
		const sp = Math.hypot(mouse.vx, mouse.vy)
		for (const l of leaves) {
			const dx = Num.subtract(l.x, mouse.x)
			const dy = Num.subtract(l.y, mouse.y)
			const d = Math.hypot(dx, dy)
			if (d < 140 && sp > 1) {
				const f = Num.subtract(1, Num.divideUnsafe(d, 140))
				if (l.resting && sp > 9) {
					liftOff(l)
					l.gy = Num.subtract(l.gy, Num.sum(40, Num.multiply(sp, 2)))
				}
				if (!l.resting) {
					l.gx = Num.sum(l.gx, Num.multiply(Num.multiply(mouse.vx, f), 0.35))
					l.gy = Num.sum(l.gy, Num.multiply(Num.multiply(mouse.vy, f), 0.25))
				}
			}

			if (l.resting) {
				const k = Num.ReducerMin.combine(1, Num.multiply(dt, 5))
				l.sy = lerp(l.sy, 0.42, k)
				l.rot = lerp(l.rot, l.restRot, k)
				l.asx = lerp(l.asx, 1, k)
				l.back = false
				l.age = Num.sum(l.age, dt)
				if (l.age > l.life) l.alpha = Num.subtract(l.alpha, Num.multiply(dt, 0.2))
				continue
			}

			const depth = Num.sum(0.45, Num.multiply(0.55, l.z))
			l.phase = Num.sum(l.phase, Num.multiply(l.omega, dt))
			const sw = Math.cos(l.phase)
			l.sy = lerp(l.sy, 1, Num.ReducerMin.combine(1, Num.multiply(dt, 3)))
			let vx: number
			let vy: number
			if (l.tumble) {
				// spins end over end and drops a little quicker, barely swaying
				l.rot = Num.sum(l.rot, Num.multiply(l.rotV, dt))
				l.flip = Num.sum(l.flip, Num.multiply(l.flipV, dt))
				l.asx = Num.ReducerMax.combine(0.14, Math.abs(Math.cos(l.flip)))
				l.back = Math.cos(l.flip) < 0
				vx = Num.multiply(Num.multiply(Num.multiply(l.amp, 0.3), l.omega), sw)
				vy = Num.multiply(l.vf, 1.15)
			} else {
				// pendulum: fastest drop mid-swing, nearly hangs at each end while tilted
				l.rot = Num.sum(l.baseRot, Num.multiply(0.6, Math.sin(l.phase)))
				l.asx = Num.sum(0.62, Num.multiply(0.38, Math.abs(sw)))
				l.back = false
				vx = Num.multiply(Num.multiply(l.amp, l.omega), sw)
				vy = Num.multiply(l.vf, Num.sum(0.12, Num.multiply(Num.multiply(1.15, sw), sw)))
			}
			l.x = Num.sum(l.x, Num.multiply(Num.sum(Num.multiply(Num.sum(vx, wind), depth), l.gx), dt))
			l.y = Num.sum(l.y, Num.multiply(Num.sum(Num.multiply(vy, depth), l.gy), dt))
			l.gx = Num.multiply(l.gx, Num.subtract(1, Num.ReducerMin.combine(1, Num.multiply(dt, 1.1))))
			l.gy = Num.multiply(l.gy, Num.subtract(1, Num.ReducerMin.combine(1, Num.multiply(dt, 1.4))))

			if (l.y >= l.groundY && l.gy >= 0) {
				l.y = l.groundY
				l.resting = true
				l.restRot = Num.sum(
					Math.abs(Math.sin(l.rot)) < 0.7
						? Num.multiply(Num.round(Num.divideUnsafe(l.rot, Math.PI), 0), Math.PI)
						: l.rot,
					rand(-0.3, 0.3),
				)
				for (let k = 0; k < 3; k = Num.increment(k))
					bit(
						Num.sum(l.x, Num.multiply(rand(-l.size, l.size), 0.6)),
						l.y,
						rand(-20, 20),
						rand(-30, -12),
						0.7,
						true,
					)
			}
		}
		mouse.vx = Num.multiply(mouse.vx, 0.85)
		mouse.vy = Num.multiply(mouse.vy, 0.85)

		const resting = Arr.filter(leaves, (l) => l.resting)
		const oldest = resting.length > 20 ? resting.reduce((a, b) => (b.age > a.age ? b : a)) : undefined
		if (oldest) oldest.age = Num.ReducerMax.combine(oldest.age, oldest.life)

		for (let k = Num.decrement(leaves.length); k >= 0; k = Num.decrement(k)) {
			const l = leaves[k]
			if (l.alpha <= 0 || l.x < -160 || l.x > Num.sum(grid.w, 160) || l.y < -300) leaves.splice(k, 1)
		}
		for (let k = Num.decrement(bits.length); k >= 0; k = Num.decrement(k)) {
			const b = bits[k]
			b.x = Num.sum(b.x, Num.multiply(b.vx, dt))
			b.y = Num.sum(b.y, Num.multiply(b.vy, dt))
			b.vx = Num.multiply(b.vx, Num.subtract(1, Num.ReducerMin.combine(1, Num.multiply(dt, 2.5))))
			b.vy = Num.multiply(b.vy, Num.subtract(1, Num.ReducerMin.combine(1, Num.multiply(dt, 2.5))))
			b.life = Num.subtract(b.life, dt)
			if (b.life <= 0) bits.splice(k, 1)
		}
	}

	function rasterize(l: Leaf) {
		const { cell, cols, rows, color, shadow } = grid
		const s = l.size
		const ca = Math.cos(-l.rot)
		const sa = Math.sin(-l.rot)
		const shade = Num.sum(0.72, Num.multiply(0.28, l.asx))
		const fade = Num.multiply(Num.subtract(1, l.z), 0.4)
		const off = l.z > 0.5 ? 2 : 1
		const veinW = Num.divideUnsafe(0.5, Num.divideUnsafe(s, cell))
		const i0 = Num.ReducerMax.combine(0, Math.floor(Num.divideUnsafe(Num.subtract(l.x, s), cell)))
		const i1 = Num.ReducerMin.combine(
			Num.decrement(cols),
			Math.ceil(Num.divideUnsafe(Num.sum(l.x, s), cell)),
		)
		const j0 = Num.ReducerMax.combine(0, Math.floor(Num.divideUnsafe(Num.subtract(l.y, s), cell)))
		const j1 = Num.ReducerMin.combine(
			Num.decrement(rows),
			Math.ceil(Num.divideUnsafe(Num.sum(l.y, s), cell)),
		)
		for (let j = j0; j <= j1; j = Num.increment(j)) {
			for (let i = i0; i <= i1; i = Num.increment(i)) {
				if (hash(i, j, l.id) > l.alpha) continue
				const px = Num.subtract(Num.multiply(Num.sum(i, 0.5), cell), l.x)
				const py = Num.divideUnsafe(Num.subtract(Num.multiply(Num.sum(j, 0.5), cell), l.y), l.sy)
				const u = Num.divideUnsafe(
					Num.divideUnsafe(Num.subtract(Num.multiply(px, ca), Num.multiply(py, sa)), s),
					l.asx,
				)
				const v = Num.divideUnsafe(Num.sum(Num.multiply(px, sa), Num.multiply(py, ca)), s)
				const rho = Math.hypot(u, v)
				if (rho > 1) continue
				const th = Math.atan2(v, u)
				const edge = radiusAt(th)
				let rgb: Rgb
				if (rho < edge) {
					const t = Num.divideUnsafe(rho, edge)
					const vein = Arr.some(
						LOBES,
						([a]) =>
							Math.cos(Num.subtract(th, a)) > 0 &&
							Num.multiply(rho, Math.abs(Math.sin(Num.subtract(th, a)))) < veinW &&
							rho < Num.multiply(edge, 0.85),
					)
					rgb = l.pal[vein ? 2 : t < 0.42 ? 0 : t < 0.78 ? 1 : 2] ?? STEM
				} else if (Math.abs(u) < veinW && v > 0 && v < 0.62) {
					rgb = STEM
				} else continue
				const lift = l.back ? 0.8 : 1
				const r = lerp(
					Num.sum(Num.multiply(Num.multiply(rgb[0], lift), shade), l.back ? 48 : 0),
					BG[0],
					fade,
				)
				const g = lerp(
					Num.sum(Num.multiply(Num.multiply(rgb[1], lift), shade), l.back ? 40 : 0),
					BG[1],
					fade,
				)
				const b = lerp(
					Num.sum(Num.multiply(Num.multiply(rgb[2], lift), shade), l.back ? 30 : 0),
					BG[2],
					fade,
				)
				const idx = Num.sum(Num.multiply(j, cols), i)
				color[idx] = (r << 16) | (g << 8) | b
				const si = Num.sum(i, off)
				const sj = Num.sum(j, off)
				if (si < cols && sj < rows)
					shadow[Num.sum(Num.multiply(sj, cols), si)] = Num.ReducerMax.combine(
						shadow[Num.sum(Num.multiply(sj, cols), si)] ?? 0,
						Num.sum(0.5, Num.multiply(0.4, l.z)),
					)
			}
		}
	}

	function rasterizeBit(b: Bit) {
		const { cell, cols, rows, glyph, glyphA } = grid
		const i = Math.floor(Num.divideUnsafe(b.x, cell))
		const j = Math.floor(Num.divideUnsafe(b.y, cell))
		if (i < 0 || j < 0 || i >= cols || j >= rows) return
		const sp = nonZeroOr(Math.hypot(b.vx, b.vy), 1)
		const c = Num.divideUnsafe(b.vx, sp)
		const s = Num.divideUnsafe(b.vy, sp)
		const k = b.dot ? 4 : Math.abs(c) > 0.92 ? 0 : Math.abs(s) > 0.92 ? 1 : Num.multiply(c, s) > 0 ? 3 : 2
		const a = Num.divideUnsafe(b.life, b.max)
		const idx = Num.sum(Num.multiply(j, cols), i)
		if (a > (glyphA[idx] ?? 0)) {
			glyph[idx] = Num.increment(k)
			glyphA[idx] = a
		}
	}

	function draw() {
		if (!ctx) return
		const { cell, cols, color, shadow, glyph, glyphA } = grid
		ctx.clearRect(0, 0, grid.w, grid.h)
		color.fill(-1)
		shadow.fill(0)
		glyph.fill(0)
		glyphA.fill(0)
		leaves.sort((a, b) => Num.subtract(a.z, b.z))
		for (const l of leaves) rasterize(l)
		for (const b of bits) rasterizeBit(b)

		const g = Num.decrement(cell)
		ctx.fillStyle = "rgb(255,255,255)"
		for (let idx = 0; idx < shadow.length; idx = Num.increment(idx)) {
			const a = shadow[idx] ?? 0
			if (a > 0 && (color[idx] ?? -1) < 0) {
				ctx.globalAlpha = Num.multiply(a, 0.05)
				ctx.fillRect(
					Num.multiply(Num.remainder(idx, cols), cell),
					Num.multiply(Math.floor(Num.divideUnsafe(idx, cols)), cell),
					g,
					g,
				)
			}
		}
		ctx.globalAlpha = 1
		for (let idx = 0; idx < color.length; idx = Num.increment(idx)) {
			const c = color[idx] ?? -1
			if (c < 0) continue
			ctx.fillStyle = `rgb(${(c >> 16) & 255},${(c >> 8) & 255},${c & 255})`
			ctx.fillRect(
				Num.multiply(Num.remainder(idx, cols), cell),
				Num.multiply(Math.floor(Num.divideUnsafe(idx, cols)), cell),
				g,
				g,
			)
		}
		ctx.font = `${Num.increment(cell)}px ui-monospace, Menlo, monospace`
		ctx.textAlign = "center"
		ctx.textBaseline = "middle"
		for (let idx = 0; idx < glyph.length; idx = Num.increment(idx)) {
			const k = glyph[idx] ?? 0
			if (k === 0 || (color[idx] ?? -1) >= 0) continue
			ctx.fillStyle = `rgba(${FG},${Num.multiply(glyphA[idx] ?? 0, 0.55)})`
			ctx.fillText(
				k === 5 ? "." : (CHARS[Num.decrement(k)] ?? "-"),
				Num.sum(Num.multiply(Num.remainder(idx, cols), cell), Num.divideUnsafe(cell, 2)),
				Num.sum(
					Num.multiply(Math.floor(Num.divideUnsafe(idx, cols)), cell),
					Num.divideUnsafe(cell, 2),
				),
			)
		}
	}

	function frame(now: number) {
		const dt = Num.multiply(
			Num.ReducerMin.combine(0.05, Num.divideUnsafe(Num.subtract(now, state.last), 1000)),
			speed,
		)
		state.last = now
		step(dt, Num.divideUnsafe(now, 1000))
		draw()
		state.raf = requestAnimationFrame(frame)
	}

	function setRunning(run: boolean) {
		cancelAnimationFrame(state.raf)
		if (!run) return
		state.last = performance.now()
		state.raf = requestAnimationFrame(frame)
	}

	resize()
	for (let k = 0; k < (narrow() ? 5 : 11); k = Num.increment(k))
		spawn(spawnX(), rand(-80, Num.multiply(grid.h, 0.8)))
	for (let k = 0; k < (narrow() ? 4 : 9); k = Num.increment(k)) spawn(spawnX(), 0, true)

	const ro = new ResizeObserver(resize)
	ro.observe(host)
	const io = new IntersectionObserver(([entry]) => {
		state.visible = entry?.isIntersecting ?? true
		setRunning(state.visible && !document.hidden)
	})
	io.observe(host)
	const onVisibility = () => setRunning(state.visible && !document.hidden)
	document.addEventListener("visibilitychange", onVisibility)
	host.addEventListener("pointermove", onMove)
	host.addEventListener("pointerleave", onLeave)
	host.addEventListener("pointerdown", onDown)
	setRunning(true)

	return () => {
		setRunning(false)
		ro.disconnect()
		io.disconnect()
		document.removeEventListener("visibilitychange", onVisibility)
		host.removeEventListener("pointermove", onMove)
		host.removeEventListener("pointerleave", onLeave)
		host.removeEventListener("pointerdown", onDown)
	}
}
