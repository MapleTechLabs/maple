import * as Num from "effect/Number"
import * as THREE from "three"
import { mailPlane } from "./aircraft"
import { anchorage, SEA } from "./coast"
import { IslandSpot } from "./island-spots"
import { group, mesh, sketchDrawing, type Running, type Scope, type Vec3 } from "./kit"
import { towerBase } from "./maple-scenery-land"
import type { World } from "./maple-scenery-plan"
import { prototypes } from "./maple-scenery-sketch"
import type { InkPalette } from "./palette"

const ivory = "#fff9ce",
	amber = "#ffb53d",
	red = "#ee4831",
	teal = "#6be9e9"

/** The same little plane as in flight, moored on twin pontoons. */
export function seaplane(scope: Scope, world: World, running: Running) {
	const [x, z] = world.meadow.point(Num.multiply(0.055, Math.PI), -4.7)
	const spot = new IslandSpot("seaplane", [x, Num.sum(SEA, 0.83), z], 1.7, 1.27, () => 0)
	const plane = mailPlane()
	const pontoons = sketchDrawing((s) => {
		const stock = prototypes()
		for (const side of [-1, 1]) {
			const y = Num.multiply(side, 7)
			s.solid(stock.box, { position: [0, y, -11], scale: [23, 3.8, 3], color: ivory })
			s.solid(stock.box, { position: [0, y, -10.1], scale: [23.2, 3.9, 1], color: red })
			s.solid(stock.box, {
				position: [13, y, -10.1],
				scale: [5, 3.7, 2.7],
				rotation: [0, -0.36, 0],
				color: ivory,
			})
			for (const dx of [-6, 6])
				s.solid(stock.box, { position: [dx, y, -6.8], scale: [1, 1, 7], color: ivory })
		}
		stock.dispose()
	}, "#231b39")
	plane.body.add(pontoons)
	plane.body.rotation.x = Num.divideUnsafe(-Math.PI, 2)
	plane.root.rotation.y = -0.18
	plane.root.scale.setScalar(0.075)
	spot.add(plane.root)
	let time = 0
	scope.frames.push((delta) => {
		if (running()) time = Num.sum(time, Num.ReducerMin.combine(0.05, delta))
		plane.root.position.y = Num.multiply(Math.sin(Num.multiply(time, 1.72)), 0.07)
		plane.root.rotation.z = Num.multiply(Math.sin(Num.multiply(time, 1.28)), 0.042)
		plane.propeller.rotation.x = Num.sum(0.64, Num.multiply(0.14, Math.sin(Num.multiply(time, 1.4))))
	})
	return spot
}

/** A soft-edged beam, with a bright core inside a wider shaft. Fade along
 * the rotating cone so its end dissolves into the sea beyond the hill. */
export function lighthouse(scope: Scope, world: World, running: Running, night: boolean) {
	const base = towerBase(world.hill)
	if (!base) return null
	const [x, y, z] = base
	const light = group({ position: [0, 1.05, 0] }, [])
	const spot = new IslandSpot("lighthouse", [x, Num.sum(y, 2.1), z], 0.87, 2.15, () => {
		spot.visible = !spot.visible
		return 0
	})
	spot.add(light)
	spot.visible = false
	const lens = mesh(
		new THREE.CylinderGeometry(0.411, 0.411, 0.635, 7),
		new THREE.MeshBasicMaterial({ color: ivory }),
	)
	const halo = mesh(
		new THREE.PlaneGeometry(4.7, 4.7),
		new THREE.ShaderMaterial({
			transparent: true,
			depthWrite: false,
			blending: THREE.AdditiveBlending,
			vertexShader: `varying vec2 v;
		void main(){
			v=uv-.5;
			vec4 p=modelViewMatrix*vec4(0.,0.,0.,1.);
			p.xy+=position.xy;
			p.z+=.44;
			gl_Position=projectionMatrix*p;
		}`,
			fragmentShader: `varying vec2 v;
		void main(){
			float d=length(v);
			float star=exp(-abs(v.x*v.y)*600.)*max(0.,1.-d*2.5);
			gl_FragColor=vec4(1.,.72,.24,.8*exp(-d*7.)+.64*star);
			#include <colorspace_fragment>
		}`,
		}),
	)
	const sweep = new THREE.Group()
	const length = 17
	const beam = mesh(
		new THREE.CylinderGeometry(2.2, 0.16, length, 28, 1, true),
		new THREE.ShaderMaterial({
			uniforms: { brightness: { value: night ? 0.57 : 0.38 } },
			transparent: true,
			depthWrite: false,
			side: THREE.FrontSide,
			blending: THREE.AdditiveBlending,
			vertexShader: `varying float distanceOut,edge;
		void main(){
			distanceOut=uv.y; edge=abs((normalMatrix*normal).z);
			gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
		}`,
			fragmentShader: `varying float distanceOut,edge;
		uniform float brightness;
		void main(){
			float strength=pow(max(0.,1.-distanceOut),1.45)*smoothstep(.0,.56,edge);
			gl_FragColor=vec4(1.,.76,.29,brightness*strength);
			#include <colorspace_fragment>
		}`,
		}),
		{ position: [Num.divideUnsafe(length, 2), 0, 0], rotation: [0, 0, Num.divideUnsafe(-Math.PI, 2)] },
	)
	sweep.add(beam)
	sweep.rotation.z = -0.14
	sweep.rotation.y = 0.46
	light.add(sweep, lens, halo)
	scope.frames.push((delta) => {
		if (spot.visible && running())
			sweep.rotation.y = Num.sum(
				sweep.rotation.y,
				Num.multiply(Num.ReducerMin.combine(delta, 0.05), 0.74),
			)
	})
	return spot
}

/** Short discoveries run once on the user's click, even with traffic paused.
 * Reduced motion shows a still illustration at the peak of the action. */
function reveal(
	scope: Scope,
	id: "sailboat" | "campfire",
	center: Vec3,
	radius: number,
	height: number,
	duration: number,
	still: number,
	paint: (time: number) => void,
) {
	let start = 0
	let frozen = false
	const spot = new IslandSpot(id, center, radius, height, (reduced) => {
		start = performance.now()
		frozen = reduced
		spot.visible = true
		paint(frozen ? still : 0)
		return Num.sum(Num.multiply(duration, 1000), 50)
	})
	spot.visible = false
	scope.frames.push(() => {
		if (!spot.visible) return
		const t = Num.divideUnsafe(Num.subtract(performance.now(), start), 1000)
		if (t >= duration) spot.visible = false
		else if (!frozen) paint(t)
	})
	return spot
}

/** A curved back and white belly taper into a narrow tail stock. */
function dolphin(palette: InkPalette) {
	const back = palette.night ? "#649bc0" : "#5084a5",
		fin = "#345575",
		belly = "#e3fbef"
	return sketchDrawing((s) => {
		const kit = prototypes()
		const ring = ([x, y, r]: Vec3, i: number): Vec3 => [
			x,
			Num.sum(y, Num.multiply(r, Math.cos(Num.divideUnsafe(Num.multiply(i, Math.PI), 4)))),
			Num.multiply(Num.multiply(r, 0.82), Math.sin(Num.divideUnsafe(Num.multiply(i, Math.PI), 4))),
		]
		const stations: readonly Vec3[] = [
			[-1, -0.27, 0.046],
			[-0.65, -0.08, 0.12],
			[-0.23, 0.035, 0.224],
			[0.25, 0.04, 0.274],
			[0.53, 0.036, 0.204],
			[0.67, 0.008, 0.088],
			[0.9, 0.012, 0.046],
		] as const
		for (const [k, a] of stations.entries()) {
			const b = stations[Num.increment(k)]
			if (!b) continue
			for (let i = 0; i < 8; i = Num.increment(i)) {
				const p = ring(a, i),
					q = ring(a, Num.increment(i)),
					r = ring(b, i),
					t = ring(b, Num.increment(i))
				s.facets([...p, ...q, ...r, ...q, ...t, ...r], i === 3 || i === 4 ? belly : back)
				if (i === 0 || i === 4) s.lines([...p, ...r])
			}
		}
		const blade = (a: Vec3, b: Vec3, c: Vec3) => {
			s.flat([...a, ...b, ...c, ...c, ...b, ...a], fin)
			s.lines([...a, ...b, ...b, ...c])
		}
		blade([0.06, 0.22, 0], [-0.36, 0.63, 0], [-0.34, 0.19, 0])
		for (const side of [-1, 1]) {
			blade([-0.77, -0.16, 0], [-1.28, -0.27, Num.multiply(0.46, side)], [-1.04, -0.3, 0])
			blade(
				[0.29, -0.014, Num.multiply(0.18, side)],
				[-0.13, -0.31, Num.multiply(0.45, side)],
				[0.02, -0.08, Num.multiply(0.14, side)],
			)
			s.solid(kit.crown, {
				position: [0.48, 0.078, Num.multiply(side, 0.174)],
				scale: 0.105,
				color: palette.ink,
			})
		}
		kit.dispose()
	}, palette.ink)
}

export function dolphins(scope: Scope, world: World, palette: InkPalette) {
	const [x, z] = anchorage(world.meadow)
	const pod = Array.from({ length: 3 }, (_, i) => {
		const swimmer = dolphin(palette)
		swimmer.scale.setScalar(i === 1 ? 0.79 : 1.04)
		const ripples = Array.from({ length: 2 }, () =>
			mesh(
				new THREE.RingGeometry(0.88, 1, 24),
				new THREE.MeshBasicMaterial({
					color: ivory,
					transparent: true,
					opacity: 0.76,
					depthWrite: false,
				}),
				{ rotation: [Num.divideUnsafe(-Math.PI, 2), 0, 0] },
			),
		)
		const spray = Array.from({ length: 7 }, () =>
			mesh(new THREE.OctahedronGeometry(0.068), new THREE.MeshBasicMaterial({ color: ivory })),
		)
		const lane = group(
			{ position: [0, -1.15, Num.sum(2.1, Num.multiply(i, 0.82))], rotation: [0, 0.54, 0] },
			[swimmer, ripples, spray],
		)
		return { lane, swimmer, ripples, spray }
	})
	const spot = reveal(scope, "sailboat", [x, Num.sum(SEA, 1.15), z], 1.4, 1.35, 4.35, 1.1, (t) => {
		for (const [i, { lane, swimmer, ripples, spray }] of pod.entries()) {
			const elapsed = Num.subtract(t, Num.multiply(i, 0.36))
			lane.visible = elapsed >= 0 && elapsed < 3.55
			if (!lane.visible) continue
			const u = Num.divideUnsafe(elapsed, 1.49)
			const jump = Math.floor(u)
			const p = Num.subtract(u, jump)
			const h = i === 1 ? 1.54 : 2.08
			swimmer.visible = jump < 2
			swimmer.position.set(
				Num.sum(-5.4, Num.multiply(5.25, u)),
				Num.subtract(Num.multiply(Num.multiply(Num.multiply(4, h), p), Num.subtract(1, p)), 0.83),
				0,
			)
			swimmer.rotation.z = Math.atan2(
				Num.multiply(Num.multiply(4, h), Num.subtract(1, Num.multiply(2, p))),
				5.25,
			)
			for (const [j, ring] of ripples.entries()) {
				const age = Num.subtract(
					elapsed,
					j === 0 && elapsed > 2.65 ? 2.8 : Num.sum(0.1, Num.multiply(j, 1.49)),
				)
				ring.visible = age > 0 && age < 1
				ring.position.set(
					j === 0 && elapsed > 2.65 ? 4.5 : Num.sum(-4.87, Num.multiply(j, 5.25)),
					0.034,
					0,
				)
				ring.scale.setScalar(Num.sum(0.18, Num.multiply(age, 1.06)))
				if (ring.material instanceof THREE.MeshBasicMaterial)
					ring.material.opacity = Num.multiply(0.86, Num.subtract(1, age))
			}
			const splash = Math.floor(Num.divideUnsafe(Num.sum(elapsed, 0.18), 1.49))
			const age = Num.subtract(Num.sum(elapsed, 0.18), Num.multiply(1.49, splash))
			for (const [k, drop] of spray.entries()) {
				drop.visible = age < 0.67
				const a = Num.multiply(k, 2.39)
				drop.position.set(
					Num.sum(
						Num.sum(-5.4, Num.multiply(5.25, splash)),
						Num.multiply(Num.multiply(age, Math.cos(a)), 1.6),
					),
					Num.multiply(age, Num.subtract(Num.sum(4, Num.remainder(k, 3)), Num.multiply(9, age))),
					Num.multiply(Num.multiply(age, Math.sin(a)), 1.42),
				)
				drop.scale.setScalar(Num.subtract(1.3, age))
			}
		}
	})
	for (const { lane } of pod) spot.add(lane)
	return spot
}

// A seven-point maple silhouette for the last burst.
const halfLeaf = [
	[0, 1.12],
	[0.18, 0.72],
	[0.38, 0.86],
	[0.31, 0.23],
	[0.62, 0.55],
	[0.66, 0.35],
	[1, 0.39],
	[0.88, 0.07],
	[1, -0.01],
	[0.55, -0.37],
	[0.61, -0.58],
	[0.065, -0.5],
	[0.045, -0.94],
	[0, -0.94],
] as const
function leafPoint(i: number) {
	const n = Num.decrement(halfLeaf.length)
	const side = i < Num.multiply(2, n) ? 1 : -1
	const k = Num.divideUnsafe(Num.remainder(i, Num.multiply(2, n)), 2)
	const [x, y] = halfLeaf[Math.floor(k)] ?? [0, 0]
	const [u, v] = halfLeaf[Num.increment(Math.floor(k))] ?? [0, 0]
	return [
		Num.multiply(side, Number.isInteger(k) ? x : Num.divideUnsafe(Num.sum(x, u), 2)),
		Number.isInteger(k) ? y : Num.divideUnsafe(Num.sum(y, v), 2),
	] as const
}

export function fireworks(scope: Scope, [x, y, z]: Vec3) {
	// All sparks and their fading trails ride in one instanced draw.
	const count = Num.multiply(Num.decrement(halfLeaf.length), 4)
	const sparks = new THREE.InstancedMesh(
		new THREE.OctahedronGeometry(1),
		new THREE.MeshBasicMaterial(),
		Num.multiply(Num.multiply(count, 3), 3),
	)
	sparks.frustumCulled = false
	const pose = new THREE.Object3D()
	const colors = [amber, teal, red]
	for (let i = 0; i < sparks.count; i = Num.increment(i)) {
		const color = colors[Math.floor(Num.divideUnsafe(i, Num.multiply(count, 3)))] ?? amber
		sparks.setColorAt(i, new THREE.Color(Num.remainder(i, 9) === 0 ? ivory : color))
	}
	const spot = reveal(scope, "campfire", [x, Num.sum(y, 0.32), z], 1, 0.92, 4.85, 3.39, (time) => {
		let slot = 0
		for (let j = 0; j < 3; j = Num.increment(j)) {
			const offset = j === 0 ? -1.86 : j === 1 ? 1.92 : 0
			const height = j === 2 ? 7.24 : 5.26
			const t = Num.subtract(time, Num.multiply(j, 0.98))
			for (let i = 0; i < count; i = Num.increment(i)) {
				const angle = Num.multiply(i, 2.4)
				const [u, v] = j === 2 ? leafPoint(i) : [Math.cos(angle), Math.sin(angle)]
				const radius = j === 2 ? 2.5 : Num.sum(1.18, Num.multiply(0.36, Num.remainder(i, 3)))
				for (let trail = 0; trail < 3; trail = Num.increment(trail)) {
					const age = Num.subtract(t, Num.multiply(trail, 0.068))
					const burst = Num.subtract(age, 0.72)
					const rise = Num.subtract(
						1,
						Num.subtract(1, Num.ReducerMin.combine(1, Num.divideUnsafe(age, 0.72))) ** 2,
					)
					const spread = Num.multiply(
						radius,
						Num.subtract(1, Math.exp(Num.multiply(-4.3, Num.ReducerMax.combine(0, burst)))),
					)
					const size =
						age < 0 || burst > 1.91
							? 0
							: burst < 0
								? i === 0
									? 0.146
									: 0
								: Num.multiply(
										Num.multiply(
											j === 2 ? 0.124 : 0.139,
											Num.ReducerMin.combine(
												1,
												Num.multiply(Num.subtract(1.91, burst), 1.45),
											),
										),
										Num.subtract(1, Num.multiply(0.29, trail)),
									)
					pose.position.set(
						Num.sum(Num.multiply(offset, rise), Num.multiply(u, spread)),
						Num.subtract(
							Num.sum(Num.multiply(height, rise), Num.multiply(v, spread)),
							Num.multiply(0.66, Num.ReducerMax.combine(0, burst) ** 2),
						),
						0,
					)
					pose.scale.setScalar(size)
					pose.updateMatrix()
					sparks.setMatrixAt(slot, pose.matrix)
					slot = Num.increment(slot)
				}
			}
		}
		sparks.instanceMatrix.needsUpdate = true
	})
	// Face the isometric camera so the leaf reads at any zoom.
	const stage = group({ rotation: [0, Num.divideUnsafe(Math.PI, 4), 0] }, [
		group({ rotation: [Num.divideUnsafe(-Math.PI, 6), 0, 0] }, [sparks]),
	])
	spot.add(stage)
	return spot
}
