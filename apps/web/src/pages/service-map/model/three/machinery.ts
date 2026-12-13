import * as Num from "effect/Number"
import { fade } from "./appearance"
import { group, type Scope, type Vec3 } from "./kit"
import { millwork, shakes, type Tools } from "./millwork"
import { breeze, variant, type MapleFinish } from "./props-kit"

/** Keep moving parts in their own batches. Each service picks up the same
 * phase after a selection change, and idle equipment stays parked. */
function drive(scope: Scope, f: MapleFinish, move: (phase: number) => void) {
	if (f.activity === 0 || f.trouble === "degraded") {
		move(0)
		return
	}
	const start = Num.divideUnsafe(variant(f.seed, 28, 628), 100)
	breeze(scope, f, (seconds) =>
		move(Num.sum(start, Num.multiply(seconds, Num.sum(0.45, Num.multiply(1.35, f.activity))))),
	)
}

export function flywheel(scope: Scope, f: MapleFinish) {
	const fan = millwork(f, ({ box, drum }) => {
		drum([0, 0, 0], 0.252, 0.082, f.iron, "x", true)
		drum([0.045, 0, 0], 0.223, 0.022, f.kraft, "x")
		drum([0.064, 0, 0], 0.196, 0.024, f.ink, "x")
		for (let i = 0; i < 6; i = Num.increment(i)) {
			const a = Num.divideUnsafe(Num.multiply(i, Math.PI), 3)
			box(
				[0.075, Num.multiply(0.114, Math.cos(a)), Num.multiply(0.114, Math.sin(a))],
				[0.046, 0.163, 0.048],
				f.kraft,
				[Num.sum(a, 0.19), 0, 0],
			)
			drum(
				[0.063, Num.multiply(0.215, Math.cos(a)), Num.multiply(0.215, Math.sin(a))],
				0.015,
				0.026,
				f.iron,
				"x",
			)
		}
		drum([0.105, 0, 0], 0.077, 0.06, f.iron, "x")
		drum([0.145, 0, 0], 0.042, 0.035, f.tape, "x")
	})
	fan.position.set(0.847, 0.415, -0.387)
	drive(scope, f, (phase) => {
		fan.rotation.x = Num.multiply(phase, 1.6)
	})
	return fan
}

export function joinery({ box, drum }: Tools, f: MapleFinish, [x, y, z]: Vec3) {
	box([Num.sum(x, 0.02), y, z], [0.045, 0.39, 0.45], f.timber)
	box([Num.sum(x, 0.05), y, z], [0.028, 0.342, 0.385], f.signal)
	box([Num.sum(x, 0.07), Num.sum(y, 0.069), z], [0.016, 0.126, 0.29], f.ink)
	for (const side of [-1, 1]) {
		box(
			[Num.sum(x, 0.082), Num.sum(y, 0.069), Num.sum(z, Num.multiply(side, 0.067))],
			[0.015, 0.09, 0.11],
			f.glass,
		)
		box(
			[Num.sum(x, 0.072), Num.subtract(y, 0.088), Num.sum(z, Num.multiply(side, 0.08))],
			[0.018, 0.113, 0.139],
			fade(f.signal, f.ink, 0.24),
		)
	}
	drum([Num.sum(x, 0.095), Num.subtract(y, 0.02), Num.subtract(z, 0.14)], 0.026, 0.04, f.kraft, "x")
}

/** A row of canvas scallops, a serving hatch and a little round attic window. */
export function outfitter(tools: Tools, f: MapleFinish, walls: number) {
	const { box, drum } = tools
	const top = Num.sum(Num.multiply(walls, 0.55), 0.205)
	for (let i = 0; i < 7; i = Num.increment(i)) {
		const x = Num.sum(0.4, Num.multiply(Num.subtract(i, 3), 0.1))
		const cloth = Num.remainder(i, 2) === 0 ? (f.gifts[0] ?? f.shutter) : f.tape
		box([x, top, 0.995], [0.1, 0.035, 0.345], cloth, [0.36, 0, 0])
		box([x, Num.subtract(top, 0.085), 1.15], [0.1, 0.068, 0.035], cloth)
		drum([x, Num.subtract(top, 0.108), 1.15], 0.05, 0.034, cloth, "z")
	}
	box([0.4, Num.subtract(top, 0.405), 0.97], [0.69, 0.06, 0.265], f.timber, undefined, true)
	for (const x of [0.15, 0.65])
		box([x, Num.subtract(top, 0.49), 0.934], [0.052, 0.216, 0.055], f.timber, [-0.69, 0, 0])
	drum([0.87, Num.sum(walls, 0.18), 0], 0.155, 0.076, f.timber, "x", true)
	drum([0.916, Num.sum(walls, 0.18), 0], 0.119, 0.032, f.glass, "x")
	box([0.94, Num.sum(walls, 0.18), 0], [0.03, 0.024, 0.25], f.timber)
	box([0.94, Num.sum(walls, 0.18), 0], [0.03, 0.25, 0.024], f.timber)
}

/** A coopered tank. The pipes and gauge project beyond the hoops and
 * the ladder follows the 45 degree facet that faces the camera. */
export function cooperage(f: MapleFinish, h: number, hoops: readonly number[]) {
	return millwork(f, ({ box, drum, sketch }) => {
		const copper = fade(f.kraft, f.gifts[0] ?? f.timber, 0.32)
		const seam = fade(f.face, f.timber, 0.47)
		for (let i = -1; i <= 3; i = Num.increment(i)) {
			const a = Num.divideUnsafe(Num.multiply(i, Math.PI), 4)
			const radial = (u: number, y: number, d: number): Vec3 => [
				Num.sum(Num.multiply(d, Math.sin(a)), Num.multiply(u, Math.cos(a))),
				y,
				Num.subtract(Num.multiply(d, Math.cos(a)), Num.multiply(u, Math.sin(a))),
			]
			for (let j = -1; j <= 1; j = Num.increment(j)) {
				box(radial(Num.multiply(0.16, j), Num.divideUnsafe(h, 2), 0.757), [0.012, h, 0.011], seam, [
					0,
					a,
					0,
				])
			}
			for (const y of hoops) {
				box(radial(0.218, y, 0.791), [0.099, 0.089, 0.024], f.iron, [0, a, 0])
				box(radial(0.218, y, 0.81), [0.038, 0.037, 0.022], f.stone, [0, a, 0])
			}
			const edge = (side: number, y: number, r: number): Vec3 =>
				radial(
					Num.multiply(Num.multiply(side, r), Math.sin(Num.divideUnsafe(Math.PI, 8))),
					y,
					Num.multiply(r, Math.cos(Num.divideUnsafe(Math.PI, 8))),
				)
			shakes(
				sketch,
				f,
				f.shingle,
				3,
				edge(-1, h, 0.98),
				edge(1, h, 0.98),
				edge(-1, Num.sum(h, 0.3), 0.44),
				edge(1, Num.sum(h, 0.3), 0.44),
			)
			if (i === 1) {
				for (const s of [-1, 1]) {
					box(
						radial(Num.multiply(0.125, s), Num.sum(Num.divideUnsafe(h, 2), 0.065), 0.87),
						[0.039, Num.sum(h, 0.052), 0.042],
						f.iron,
						[0, a, 0],
						true,
					)
					for (const y of [0.12, Num.subtract(h, 0.12)])
						box(radial(Num.multiply(0.125, s), y, 0.81), [0.05, 0.053, 0.138], f.iron, [0, a, 0])
				}
				for (let y = 0.14; y < h; y = Num.sum(y, 0.16))
					box(radial(0, y, 0.884), [0.25, 0.033, 0.036], f.stone, [0, a, 0])
			}
		}
		// Copper return with a cast elbow and an enamel dial.
		drum([-0.185, Num.divideUnsafe(h, 2), 0.882], 0.061, h, copper, "y", true)
		for (const y of [0.15, Num.subtract(h, 0.15)]) {
			drum([-0.185, y, 0.842], 0.072, 0.2, copper, "z")
			drum([-0.185, y, 0.882], 0.086, 0.053, f.iron)
		}
		const dial = Num.subtract(h, 0.28)
		drum([-0.06, dial, 0.909], 0.185, 0.146, f.timber, "z", true)
		drum([-0.06, dial, 0.99], 0.16, 0.038, f.kraft, "z")
		drum([-0.06, dial, 1.016], 0.136, 0.032, f.tape, "z")
		for (let k = -3; k <= 3; k = Num.increment(k)) {
			const a = Num.multiply(k, 0.56)
			box(
				[
					Num.sum(-0.06, Num.multiply(Math.sin(a), 0.11)),
					Num.sum(dial, Num.multiply(Math.cos(a), 0.11)),
					1.036,
				],
				[0.014, 0.033, 0.016],
				k > 1 ? copper : f.ink,
				[0, 0, -a],
			)
		}
		const a = Num.multiply(Num.subtract(f.activity, 0.5), 3.1)
		box(
			[
				Num.sum(-0.06, Num.multiply(Math.sin(a), 0.04)),
				Num.sum(dial, Num.multiply(Math.cos(a), 0.04)),
				1.05,
			],
			[0.019, 0.129, 0.024],
			f.ink,
			[0, 0, -a],
		)
		drum([-0.06, dial, 1.063], 0.035, 0.023, copper, "z")
		const level = Num.multiply(Num.subtract(h, 0.4), Num.sum(0.18, Num.multiply(0.82, f.activity)))
		box([0.864, Num.divideUnsafe(h, 2), 0.155], [0.115, Num.subtract(h, 0.26), 0.2], f.iron)
		box([0.928, Num.divideUnsafe(h, 2), 0.155], [0.026, Num.subtract(h, 0.4), 0.114], f.glass)
		box([0.948, Num.sum(0.2, Num.divideUnsafe(level, 2)), 0.155], [0.024, level, 0.116], f.hazard)
		for (let y = 0.34; y < Num.subtract(h, 0.21); y = Num.sum(y, 0.14))
			box([0.963, y, 0.116], [0.021, 0.013, 0.058], f.ink)
	})
}

export function sawmill(scope: Scope, f: MapleFinish, height: number) {
	const truss = millwork(f, ({ box, drum }) => {
		for (const s of [-1, 1]) {
			const x = Num.multiply(0.72, s)
			box([x, Num.divideUnsafe(height, 2), -0.592], [0.108, height, 0.051], f.timber)
			for (const y of [0.39, Num.subtract(height, 0.19)]) {
				box([x, y, -0.7], [0.236, 0.118, 0.275], f.iron)
				drum([x, y, -0.553], 0.033, 0.036, f.kraft, "z")
			}
			box(
				[Num.multiply(s, 0.528), Num.subtract(height, 0.301), -0.675],
				[0.097, 0.564, 0.112],
				f.timber,
				[0, 0, Num.multiply(s, 0.78)],
				true,
			)
			box([Num.multiply(s, 0.72), 0.455, -0.488], [0.111, 0.52, 0.11], f.timber, [0.73, 0, 0])
			box([Num.multiply(s, 0.705), 0.158, 0.851], [0.16, 0.285, 0.06], f.iron)
			drum([Num.multiply(s, 0.705), 0.162, 0.895], 0.04, 0.034, f.kraft, "z")
		}
		box([0, Num.subtract(height, 0.135), -0.51], [1.81, 0.062, 0.1], f.iron)
		box([0, Num.sum(height, 0.108), -0.538], [1.86, 0.047, 0.076], f.timber)
		for (let k = -3; k <= 3; k = Num.increment(k))
			box(
				[Num.multiply(k, 0.17), 0.157, 0.862],
				[0.132, 0.149, 0.052],
				Num.remainder(k, 2) === 0 ? f.kraft : f.timber,
			)
	})
	const trolley = millwork(f, ({ box, drum }) => {
		box([0, 0, 0], [0.36, 0.16, 0.22], f.iron, undefined, true)
		for (const s of [-1, 1]) {
			drum([Num.multiply(0.11, s), 0.07, 0.111], 0.086, 0.078, f.timber, "z", true)
			drum([Num.multiply(0.11, s), 0.07, 0.16], 0.045, 0.035, f.kraft, "z")
		}
		box([0, -0.055, 0.128], [0.32, 0.052, 0.045], f.hazard)
	})
	const ropes = millwork(f, ({ box }) => {
		for (const s of [-1, 1]) box([Num.multiply(s, 0.069), -0.5, 0], [0.025, 1, 0.025], f.ink)
	})
	const block = millwork(f, ({ box, drum }) => {
		box([0, 0, 0], [0.204, 0.118, 0.142], f.hazard, undefined, true)
		drum([0, 0, 0.074], 0.043, 0.038, f.iron, "z")
		box([0, -0.099, 0], [0.032, 0.121, 0.037], f.iron)
		box([0.042, -0.16, 0], [0.113, 0.036, 0.036], f.iron)
		box([0.094, -0.134, 0], [0.035, 0.083, 0.036], f.iron, [0, 0, -0.28])
	})
	const carrier = group({ position: [0, Num.subtract(height, 0.2), -0.419] }, [trolley, ropes, block])
	drive(scope, f, (phase) => {
		carrier.position.x = Num.subtract(-0.082, Num.multiply(0.35, Math.cos(phase)))
		const drop = Num.sum(
			0.155,
			Num.multiply(
				Num.subtract(height, 0.99),
				Num.sum(0.41, Num.multiply(0.29, Math.sin(Num.multiply(phase, 2)))),
			),
		)
		ropes.scale.y = drop
		block.position.y = -drop
	})
	return [truss, carrier]
}

export function gatehouse(scope: Scope, f: MapleFinish, posts: number) {
	const peak = Num.sum(posts, 0.9)
	const red = f.gifts[0] ?? f.shutter
	const cabin = millwork(f, ({ box, drum, cone }) => {
		for (const s of [-1, 1]) {
			for (const z of [-0.45, 0.45]) {
				for (const y of [0.224, Num.subtract(posts, 0.11)])
					box([Num.multiply(s, 0.6), y, z], [0.216, 0.1, 0.212], f.iron)
				box(
					[Num.multiply(s, 0.6), Num.sum(posts, 0.22), Num.multiply(z, 0.64)],
					[0.093, 0.48, 0.086],
					f.kraft,
					[z > 0 ? 0.79 : -0.79, 0, 0],
				)
			}
			box([Num.multiply(s, 0.6), posts, 0.0], [0.146, 0.092, 1.12], f.timber)
			box([Num.multiply(s, 0.6), Num.sum(posts, 0.27), 0.605], [0.074, 0.042, 0.298], f.timber)
			drum([Num.multiply(s, 0.6), Num.sum(posts, 0.16), 0.713], 0.089, 0.204, f.glass, "y", true)
			for (const y of [Num.sum(posts, 0.05), Num.sum(posts, 0.263)])
				drum([Num.multiply(s, 0.6), y, 0.713], 0.098, 0.045, f.iron)
		}
		box([0, Num.subtract(peak, 0.033), 0], [0.513, 0.146, 0.49], f.timber, undefined, true)
		box([0, Num.sum(peak, 0.19), 0], [0.347, 0.312, 0.347], f.glass)
		for (const x of [-0.176, 0, 0.176])
			for (const z of [-0.176, 0.176]) box([x, Num.sum(peak, 0.19), z], [0.041, 0.33, 0.041], f.timber)
		box([0, Num.sum(peak, 0.344), 0], [0.484, 0.052, 0.484], f.iron)
		cone([0, Num.sum(peak, 0.494), 0], 0.38, 0.314, red)
		drum([0, Num.sum(peak, 0.69), 0], 0.047, 0.149, f.kraft)
		box([0.5, 0.21, 1], [0.186, 0.42, 0.18], f.face, undefined, true)
		box([0.5, 0.41, 1], [0.214, 0.073, 0.214], f.iron)
		drum([0.5, 0.343, 1.131], 0.085, 0.058, f.kraft, "z", true)
	})
	const arm = millwork(f, ({ box }) => {
		for (let i = 0; i < 8; i = Num.increment(i))
			box(
				[Num.subtract(-0.063, Num.multiply(i, 0.126)), 0, 0],
				[0.126, 0.08, 0.08],
				Num.remainder(i, 2) === 0 ? red : f.tape,
			)
		box([0.102, 0, 0], [0.191, 0.125, 0.11], f.iron)
	})
	arm.position.set(0.5, 0.343, 1.064)
	drive(scope, f, (phase) => {
		const lift = Num.ReducerMin.combine(
			1,
			Num.ReducerMax.combine(0, Num.subtract(0.5, Num.multiply(1.6, Math.cos(phase)))),
		)
		arm.rotation.z = Num.multiply(
			Num.multiply(Num.multiply(-1.24, lift), lift),
			Num.subtract(3, Num.multiply(2, lift)),
		)
	})
	return [cabin, arm]
}
