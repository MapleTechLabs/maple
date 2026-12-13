import { floatingRemainder, PI, cos, hypot, sin } from "@maple/math"
import * as THREE from "three"
import { Number as Num, Array as Arr } from "effect"
import { group, mesh, place, sketchDrawing, type Vec3 } from "./kit"
import { prototypes } from "./maple-scenery-sketch"
import type { Flight, Point } from "./flight"
import type { Size } from "./camera"

const glass = "#73dced",
	gleam = "#fff99b",
	shadow = "#10132b"
const crimson = "#ed4332",
	cream = "#fff3cd",
	gold = "#ffb632",
	navy = "#381e37"

/** A little radial-engine mail plane, looking along local +x. The main wing,
 * tailplane, striped rudder, canopy and cowling are one low-poly drawing. */
export function mailPlane() {
	const fuselage = sketchDrawing((s) => {
		const kit = prototypes()
		const box = (position: Vec3, scale: Vec3, color: string) =>
			s.solid(kit.box, { position, scale, color })
		const barrel = (position: Vec3, scale: Vec3, color: string) =>
			s.solid(kit.log, { position, scale, color, rotation: [0, 0, Num.divideUnsafe(-PI, 2)] })
		s.solid(kit.cap, {
			position: [-4, 0, 0],
			scale: [6, 31, 6],
			rotation: [0, 0, Num.divideUnsafe(PI, 2)],
			color: crimson,
		})
		barrel([10, 0, 0], [6.3, 6, 6.3], crimson)
		barrel([13, 0, 0], [6.4, 2, 6.4], cream)
		barrel([15, 0, 0], [5.3, 2, 5.3], navy)
		barrel([18, 0, 0], [2.3, 4, 2.3], gold)
		box([3, 0, -1], [9, 46, 2.8], crimson)
		box([-15, 0, 0], [5, 18, 1.7], cream)
		box([-16, 0, 3], [6, 1.5, 6], crimson)
		box([-16, 0, 5], [6.1, 1.6, 1.6], cream)
		for (const side of [-1, 1]) {
			box([3, Num.multiply(side, 17), -1], [9.2, 3, 3], cream)
			box([3, Num.multiply(side, 21), -1], [9.2, 2, 3], gold)
			box([-15, Num.multiply(side, 8), 0], [5.1, 2, 1.8], crimson)
			box([4, Num.multiply(side, 5), -5], [2, 1, 6], navy)
			box([4, Num.multiply(side, 5), -8], [4, 2, 3], navy)
		}
		s.solid(kit.crown, { position: [1, 0, 5], scale: [17, 12, 12], color: glass })
		box([2, 0, 8.5], [3, 2, 1], cream)
		kit.dispose()
	}, navy)
	const propeller = mesh(
		new THREE.BoxGeometry(1.3, 21, 1.6),
		new THREE.MeshBasicMaterial({ color: cream }),
		{ position: [17, 0, 0] },
	)
	const body = group({}, [fuselage, propeller])
	return { body, propeller, root: group({}, [body]) }
}

const hoop = () =>
	group({}, [
		mesh(new THREE.TorusGeometry(21, 5, 8, 36), new THREE.MeshBasicMaterial({ color: navy })),
		mesh(new THREE.TorusGeometry(21, 3.8, 8, 36), new THREE.MeshBasicMaterial({ color: gold }), {
			position: [0, 0, 2],
		}),
		mesh(new THREE.TorusGeometry(20, 1.25, 6, 36), new THREE.MeshBasicMaterial({ color: gleam }), {
			position: [0, 0, 5],
		}),
	])
const parcel = () =>
	sketchDrawing((s) => {
		const kit = prototypes()
		s.solid(kit.box, { position: [0, 0, 0], scale: [18, 18, 18], color: crimson })
		for (const scale of [
			[4, 19, 19],
			[19, 4, 19],
		] as const)
			s.solid(kit.box, { position: [0, 0, 0], scale, color: cream })
		kit.dispose()
	}, navy)

const dots = (count: number, color: string, size: number) =>
	new THREE.InstancedMesh(new THREE.OctahedronGeometry(size), new THREE.MeshBasicMaterial({ color }), count)

/** One orthographic foreground pass. The flight deck renders the island once
 * underneath it, leaving the full frame budget for steering. */
export function aircraft() {
	const scene = new THREE.Scene()
	const camera = new THREE.OrthographicCamera(0, 1, 1, 0, 1, 500)
	camera.position.z = 300
	const plane = mailPlane()
	const gift = parcel()
	const rings = Array.from({ length: 5 }, hoop)
	const route = dots(160, cream, 2.3)
	const exhaust = dots(15, "#ffefcc", 3.7)
	const spark = dots(22, gold, 4.6)
	const pose = new THREE.Object3D()
	for (const cloud of [route, exhaust, spark]) cloud.frustumCulled = false
	const trail: Point[] = []
	const flash = { x: 0, y: 0, age: 1 }
	const shade = new THREE.Mesh(
		new THREE.PlaneGeometry(1, 1),
		new THREE.MeshBasicMaterial({ color: shadow, transparent: true, opacity: 0.36, depthWrite: false }),
	)
	scene.add(shade, plane.root, gift, ...rings, route, spark, exhaust)
	const dot = (batch: THREE.InstancedMesh, i: number, x: number, y: number, z: number, scale: number) => {
		pose.position.set(x, y, z)
		pose.scale.setScalar(scale)
		pose.updateMatrix()
		batch.setMatrixAt(i, pose.matrix)
	}
	let clock = 0
	const draw = (f: Flight, { width, height }: Size, dt: number, cover: boolean, motion: boolean) => {
		camera.right = width
		camera.top = height
		camera.updateProjectionMatrix()
		shade.scale.set(width, height, 1)
		shade.position.set(Num.divideUnsafe(width, 2), Num.divideUnsafe(height, 2), -80)
		shade.material.opacity = cover ? 0.57 : 0.32
		if (motion) clock = Num.sum(clock, dt)
		const p = f.plane
		const scale = THREE.MathUtils.clamp(
			Num.divideUnsafe(Num.ReducerMin.combine(width, height), 545),
			0.8,
			1.25,
		)
		const bank = motion ? Num.multiply(sin(Num.multiply(clock, 3)), 0.1) : 0
		plane.root.position.set(
			cover ? Num.divideUnsafe(width, 2) : p.x,
			cover
				? Num.sum(Num.divideUnsafe(height, 2), Num.ReducerMin.combine(168, Num.multiply(height, 0.3)))
				: Num.subtract(height, p.y),
			90,
		)
		plane.root.rotation.z = cover ? 0.25 : -f.heading
		plane.body.rotation.x = cover ? Num.sum(-0.58, bank) : Num.sum(-0.34, motion ? f.bank : 0)
		plane.propeller.rotation.x = Num.multiply(clock, 29)
		plane.root.scale.setScalar(cover ? Num.ReducerMin.combine(3.4, Num.divideUnsafe(height, 194)) : scale)
		if (!cover && motion && hypot(f.velocity.x, f.velocity.y) > 5) trail.unshift({ ...p })
		else if (cover) trail.length = 0
		else trail.pop()
		trail.length = Num.ReducerMin.combine(15, trail.length)
		Arr.forEach(trail, (pt, i) =>
			dot(exhaust, i, pt.x, Num.subtract(height, pt.y), 56, Num.subtract(1, Num.divideUnsafe(i, 15))),
		)
		exhaust.count = cover ? 0 : trail.length
		exhaust.instanceMatrix.needsUpdate = true
		flash.age = Num.sum(flash.age, dt)
		spark.visible = !cover && motion && flash.age < 0.44
		if (spark.visible) {
			const u = Num.divideUnsafe(flash.age, 0.44)
			for (let i = 0; i < spark.count; i = Num.increment(i)) {
				const r = Num.multiply(
					Num.subtract(1, Num.subtract(1, u) ** 3),
					Num.sum(28, Num.multiply(Num.remainder(i, 5), 8)),
				)
				dot(
					spark,
					i,
					Num.sum(flash.x, Num.multiply(r, cos(Num.multiply(i, 2.4)))),
					Num.subtract(
						Num.sum(Num.subtract(height, flash.y), Num.multiply(r, sin(Num.multiply(i, 2.4)))),
						Num.multiply(Num.multiply(u, u), 13),
					),
					130,
					Num.subtract(1, u),
				)
			}
			spark.instanceMatrix.needsUpdate = true
		}
		let count = 0
		gift.visible = false
		Arr.forEach(rings, (ring, i) => {
			const to = f.route[i]
			ring.visible = !cover && i >= f.gate && to !== undefined
			if (!ring.visible || !to) return
			const active = i === f.gate
			place(ring, {
				position: [to.x, Num.subtract(height, to.y), 12],
				scale: active
					? Num.multiply(scale, Num.sum(1, Num.multiply(0.07, sin(Num.multiply(clock, 6)))))
					: Num.multiply(0.61, scale),
			})
			if (i === Num.decrement(f.route.length)) {
				gift.visible = true
				gift.position.set(to.x, Num.subtract(height, to.y), 28)
				gift.rotation.set(-0.45, Num.sum(0.55, bank), 0.2)
				gift.scale.setScalar(active ? scale : Num.multiply(scale, 0.72))
			}
			const from = active ? p : f.route[Num.decrement(i)]
			if (!from) return
			const span = hypot(Num.subtract(to.x, from.x), Num.subtract(to.y, from.y))
			for (
				let d = Num.sum(15, floatingRemainder(Num.multiply(clock, 24), 14));
				d < Num.subtract(span, 15) && count < 160;
				d = Num.sum(d, 14)
			) {
				const slot = count
				count = Num.increment(count)
				dot(
					route,
					slot,
					Num.sum(from.x, Num.divideUnsafe(Num.multiply(Num.subtract(to.x, from.x), d), span)),
					Num.subtract(
						Num.subtract(height, from.y),
						Num.divideUnsafe(Num.multiply(Num.subtract(to.y, from.y), d), span),
					),
					0,
					active ? 1.25 : 0.68,
				)
			}
		})
		route.count = count
		route.instanceMatrix.needsUpdate = true
	}
	return { scene, camera, draw, burst: (p: Point) => Object.assign(flash, p, { age: 0 }) }
}
