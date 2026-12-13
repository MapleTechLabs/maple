import { beltDeck, transferTable, type TransportProps } from "./belt-deck"
import { beltInk, dim, fade, type InkPalette } from "./appearance"
import type { BeltStyle, FactoryLink } from "./factory-routing"
import * as THREE from "three"
import { type Child, group, inkBox, inkLines, inkSolid, type Scope, shadeFaces } from "./kit"
import { factoryMotion } from "./motion"
import { Number as Num, Array as Arr } from "effect"
import { codeUnitAt } from "@maple/strings"

/** A canvas texture built once per scope under `key`. */
function cachedTexture(scope: Scope, key: string, build: () => THREE.Texture) {
	const cached = scope.shared.get(key)
	if (cached) return cached
	const texture = build()
	scope.shared.set(key, texture)
	return texture
}

function paintTexture(width: number, height: number, draw: (context: CanvasRenderingContext2D) => void) {
	const canvas = document.createElement("canvas")
	canvas.width = width
	canvas.height = height
	const context = canvas.getContext("2d")
	if (context) draw(context)
	const texture = new THREE.CanvasTexture(canvas)
	texture.colorSpace = THREE.SRGBColorSpace
	return texture
}

/** A slatted wooden crate face with an ink border, shared by every crate. */
function parcelTexture(scope: Scope, palette: InkPalette, mail: boolean) {
	return cachedTexture(scope, `parcel:${mail}:${palette.kraft}:${palette.ink}`, () => {
		const texture = paintTexture(64, 64, (context) => {
			context.fillStyle = mail ? palette.birch : palette.kraft
			context.fillRect(0, 0, 64, 64)
			const timber = fade(palette.kraft, palette.trunk, 0.42)
			context.fillStyle = mail ? palette.tape : timber
			context.fillRect(0, 21, 64, 22)
			context.fillStyle = palette.ink
			for (const y of [20, 42]) context.fillRect(0, y, 64, 2)
			for (const x of [5, 51]) {
				context.fillStyle = mail ? (palette.gifts[0] ?? palette.trunk) : palette.trunk
				context.fillRect(x, 0, 8, 64)
				context.fillStyle = palette.kraft
				context.fillRect(Num.increment(x), 0, 2, 64)
				context.fillStyle = palette.tape
				for (const y of [7, 53]) context.fillRect(Num.sum(x, 3), y, 3, 3)
			}
			// Paper waybill and red seal on every crate.
			context.fillStyle = palette.tape
			context.fillRect(18, 16, 28, 21)
			context.fillStyle = palette.trunk
			context.fillRect(21, 20, 19, 3)
			context.fillRect(21, 26, 10, 3)
			context.fillStyle = palette.gifts[0] ?? palette.soil
			context.fillRect(34, 26, 9, 9)
			context.strokeStyle = palette.ink
			context.lineWidth = 4
			context.strokeRect(2, 2, 60, 60)
		})
		texture.anisotropy = 4
		return texture
	})
}

function parcelGeometry(size: readonly [number, number, number], phases: Float32Array) {
	const [w, h, d] = size
	const box = shadeFaces(new THREE.BoxGeometry(w, h, d))
	box.setAttribute("factoryPhase", new THREE.InstancedBufferAttribute(phases, 1))
	return box
}

/** A tapered octagonal sap bucket, flat-shaded per facet like the tanks. Its
 * groups stay: 0 is the staved side, 1 and 2 the sap surface and base. */
function bucketGeometry(size: number, phases: Float32Array) {
	const height = Num.multiply(size, 0.9)
	const bucket = new THREE.CylinderGeometry(
		Num.multiply(size, 0.5),
		Num.multiply(size, 0.4),
		height,
		8,
	).toNonIndexed()
	bucket.computeVertexNormals()
	bucket.setAttribute("factoryPhase", new THREE.InstancedBufferAttribute(phases, 1))
	// Motion lifts parcels by half the crate size; sit the shorter bucket on the deck.
	return shadeFaces(bucket.translate(0, Num.divideUnsafe(Num.subtract(height, size), 2), 0))
}

/** Eight staves with two iron hoops, wrapped once around the bucket. */
function bucketTexture(scope: Scope, palette: InkPalette) {
	return cachedTexture(scope, `bucket:${palette.stone}:${palette.ink}`, () =>
		paintTexture(128, 32, (context) => {
			context.fillStyle = palette.stone
			context.fillRect(0, 0, 128, 32)
			context.fillStyle = palette.ink
			for (let x = 0; x < 128; x = Num.sum(x, 16)) context.fillRect(x, 0, 1.5, 32)
			for (const y of [5, 23]) context.fillRect(0, y, 128, 3)
			context.fillRect(0, 0, 128, 2)
			context.fillRect(0, 30, 128, 2)
		}),
	)
}

/** Bark for the log's side and growth rings for its cut ends, outlined in ink. */
function logTextures(scope: Scope, palette: InkPalette) {
	const key = `${palette.trunk}:${palette.kraft}:${palette.ink}`
	// Side UVs wrap the circumference on u, so constant-u grooves run along the log.
	const bark = cachedTexture(scope, `log-bark:${key}`, () =>
		paintTexture(128, 32, (context) => {
			context.fillStyle = palette.trunk
			context.fillRect(0, 0, 128, 32)
			context.fillStyle = palette.ink
			for (let x = 4; x < 128; x = Num.sum(x, 11))
				context.fillRect(
					x,
					Num.sum(3, Num.remainder(x, 7)),
					1.5,
					Num.subtract(22, Num.remainder(x, 5)),
				)
			context.fillRect(0, 0, 128, 2.5)
			context.fillRect(0, 29.5, 128, 2.5)
		}),
	)
	const grain = cachedTexture(scope, `log-grain:${key}`, () =>
		paintTexture(64, 64, (context) => {
			context.fillStyle = palette.kraft
			context.fillRect(0, 0, 64, 64)
			context.strokeStyle = palette.ink
			for (const [radius, width] of [
				[29, 4],
				[19, 1.5],
				[10, 1.5],
				[3, 1.5],
			] as const) {
				context.lineWidth = width
				context.beginPath()
				context.arc(32, 32, radius, 0, Num.multiply(Math.PI, 2))
				context.stroke()
			}
		}),
	)
	return [bark, grain] as const
}

/** A log rolling crosswise on the belt: its axis runs across the deck (local x),
 * and it rests on the deck although the motion shader lifts every cargo by `lift`. */
function logGeometry(size: number, lift: number, phases: Float32Array) {
	const radius = Num.multiply(size, 0.34)
	const log = new THREE.CylinderGeometry(radius, radius, Num.multiply(size, 1.45), 10)
	log.rotateZ(Num.divideUnsafe(Math.PI, 2))
	log.translate(0, Num.subtract(radius, lift), 0)
	shadeFaces(log)
	log.setAttribute("factoryPhase", new THREE.InstancedBufferAttribute(phases, 1))
	return log
}

/** Cargo per belt: denser on longer and busier belts, so traffic reads as a
 * working line rather than a few boxes. */
export function cargoCount(length: number, callsPerSecond: number) {
	const busy = THREE.MathUtils.clamp(Num.divideUnsafe(Math.log10(Num.increment(callsPerSecond)), 3), 0, 1)
	return Num.round(
		THREE.MathUtils.clamp(Num.multiply(length, Num.sum(0.31, Num.multiply(busy, 0.54))), 1, 38),
		0,
	)
}

function instanced(
	geometry: THREE.BufferGeometry,
	material: THREE.Material | Array<THREE.Material>,
	count: number,
) {
	const cargo = new THREE.InstancedMesh(geometry, material, count)
	cargo.frustumCulled = false
	return cargo
}

/** Allocate a single sequence of slots across the incoming cargo types.
 * Give spare slots to the stream furthest behind its share of the flow. */
export function cargoSlots(cargo: TransportProps["cargo"], phases: Float32Array) {
	const streams = Arr.map(cargo, ([style, rate]) => ({ style, rate, credit: 0, slots: [] as number[] }))
	const total = Arr.reduce(streams, 0, (n, stream) => Num.sum(n, stream.rate))
	for (const phase of phases) {
		let next = streams[0]
		if (!next) break
		for (const stream of streams) {
			stream.credit = Num.sum(stream.credit, stream.rate)
			if (stream.credit > next.credit) next = stream
		}
		next.slots.push(phase)
		next.credit = Num.subtract(next.credit, total)
	}
	return Arr.filter(streams, (stream) => stream.slots.length > 0)
}

function parcels(
	scope: Scope,
	{ link, span, palette, cargo }: TransportProps,
	size: number,
	distance: THREE.IUniform<number>,
	seed: number,
) {
	const length = link.curve.getLength()
	const capacity = Num.ReducerMax.combine(1, Math.floor(Num.divideUnsafe(length, Num.multiply(size, 1.95))))
	const count = Num.ReducerMin.combine(capacity, cargoCount(length, link.edge.callsPerSecond))
	const motion = factoryMotion(scope, link, count, distance, Num.divideUnsafe(size, 2), span, seed)
	return Arr.map(cargoSlots(cargo, motion.phases), ({ style, slots }) =>
		cargoMesh(scope, palette, style, size, new Float32Array(slots), motion.material),
	)
}

function cargoMesh(
	scope: Scope,
	palette: InkPalette,
	style: BeltStyle,
	size: number,
	phases: Float32Array,
	material: ReturnType<typeof factoryMotion>["material"],
) {
	const count = phases.length
	const paint = (params: THREE.MeshBasicMaterialParameters) =>
		Object.assign(new THREE.MeshBasicMaterial({ ...params, vertexColors: true }), material)
	if (style === "freight") {
		const [bark, grain] = logTextures(scope, palette)
		return instanced(
			logGeometry(size, Num.divideUnsafe(size, 2), phases),
			[paint({ map: bark }), paint({ map: grain }), paint({ map: grain })],
			count,
		)
	}
	if (style === "sap") {
		return instanced(
			bucketGeometry(size, phases),
			[
				paint({ map: bucketTexture(scope, palette) }),
				paint({ color: fade(palette.glow, palette.kraft, 0.45) }),
				paint({ color: palette.stone }),
			],
			count,
		)
	}
	const mail = style === "post"
	const box = parcelGeometry([size, mail ? Num.multiply(size, 0.54) : size, size], phases)
	if (mail) box.translate(0, Num.multiply(-size, 0.23), 0)
	return instanced(box, paint({ map: parcelTexture(scope, palette, mail) }), count)
}

/** A level, straight 1.2 unit stretch of belt, if the route has one. */
function straightStretch(curve: THREE.Curve<THREE.Vector3>) {
	const span = Num.divideUnsafe(1.2, curve.getLength())
	for (const t of [0.3, 0.7, 0.2, 0.8]) {
		if (Num.subtract(t, Num.divideUnsafe(span, 2)) < 0.05 || Num.sum(t, Num.divideUnsafe(span, 2)) > 0.95)
			continue
		const a = curve.getTangentAt(Num.subtract(t, Num.divideUnsafe(span, 2))),
			b = curve.getTangentAt(Num.sum(t, Num.divideUnsafe(span, 2)))
		if (a.dot(b) > 0.999 && Math.abs(a.y) < 0.01) return { point: curve.getPointAt(t), tangent: a }
	}
	return null
}

/** A short covered bridge: a shingled pitched roof on four posts over the planks. */
function coveredSpan(
	_scope: Scope,
	{
		curve,
		width,
		ink,
		roof,
	}: { curve: THREE.Curve<THREE.Vector3>; width: number; ink: string; roof: string },
): Child {
	const stretch = straightStretch(curve)
	if (!stretch) return null
	const r = Num.divideUnsafe(Num.sum(width, 0.24), Math.sqrt(3))
	const prism = new THREE.CylinderGeometry(r, r, 1.2, 3, 1, false, Num.divideUnsafe(Math.PI, 2))
		.rotateZ(Num.divideUnsafe(Math.PI, 2))
		.scale(1, 0.6, 1)
	const { point, tangent } = stretch
	const eave = 0.55
	const base = Num.multiply(-0.3, r),
		ridge = Num.multiply(0.6, r),
		half = Num.divideUnsafe(Num.multiply(r, Math.sqrt(3)), 2)
	const lift = Num.subtract(eave, base)
	const z = Num.sum(Num.divideUnsafe(width, 2), 0.04)
	const posts = Arr.flatMap([-0.5, 0.5], (x) => Arr.flatMap([-z, z], (side) => [x, 0, side, x, eave, side]))
	const shingles = Arr.flatMap([Num.divideUnsafe(1, 3), Num.divideUnsafe(2, 3)], (f) =>
		Arr.flatMap([-1, 1], (side) => {
			const y = Num.sum(Num.sum(lift, base), Num.multiply(Num.subtract(ridge, base), f))
			return [
				-0.6,
				y,
				Num.multiply(Num.multiply(side, half), Num.subtract(1, f)),
				0.6,
				y,
				Num.multiply(Num.multiply(side, half), Num.subtract(1, f)),
			]
		}),
	)
	return group(
		{
			position: [point.x, Num.sum(point.y, 0.004), point.z],
			rotation: [0, Math.atan2(-tangent.z, tangent.x), 0],
		},
		[
			inkLines(posts, ink),
			inkSolid({ geometry: prism, position: [0, lift, 0], color: roof, ink }),
			inkLines(shingles, ink),
		],
	)
}

/** A lantern post on the outside of one elbow, its lamp hung back over the turn. */
function lanternPost(
	_scope: Scope,
	{
		link,
		width,
		seed,
		palette,
		recede,
	}: {
		link: FactoryLink
		width: number
		seed: number
		palette: InkPalette
		recede: (color: string) => string
	},
): Child {
	const elbows = Arr.filter(
		link.curve.curves,
		(curve) =>
			curve instanceof THREE.QuadraticBezierCurve3 &&
			Math.abs(Num.subtract(curve.v0.y, curve.v2.y)) < 0.001 &&
			Math.abs(Num.subtract(curve.v0.x, curve.v2.x)) > 0.06 &&
			Math.abs(Num.subtract(curve.v0.z, curve.v2.z)) > 0.06,
	)
	const elbow = elbows[Num.remainder(seed, Num.ReducerMax.combine(1, elbows.length))]
	if (!(elbow instanceof THREE.QuadraticBezierCurve3)) return null
	const inside = elbow.v0.clone().add(elbow.v2).multiplyScalar(0.5)
	const out = elbow.v1.clone().sub(inside).setY(0).normalize()
	const foot = elbow.v1.clone().addScaledVector(out, Num.sum(Num.divideUnsafe(width, 2), 0.14))
	const arm = foot.clone().addScaledVector(out, -0.2)
	const top = Num.sum(foot.y, 0.78)
	return group({}, [
		inkBox({
			position: [foot.x, Num.sum(foot.y, 0.39), foot.z],
			size: [0.05, 0.78, 0.05],
			color: recede(palette.trunk),
			ink: recede(palette.ink),
		}),
		inkLines(
			[
				foot.x,
				top,
				foot.z,
				arm.x,
				top,
				arm.z,
				arm.x,
				top,
				arm.z,
				arm.x,
				Num.subtract(top, 0.06),
				arm.z,
			],
			recede(palette.ink),
		),
		inkBox({
			position: [arm.x, Num.subtract(top, 0.12), arm.z],
			size: [0.1, 0.12, 0.1],
			color: recede(palette.glow),
			ink: recede(palette.ink),
		}),
	])
}

/** Deck width: queue conveyors are wide, call belts swell with traffic. */
function beltWidth(link: FactoryLink) {
	return link.kind === "conveyor" ? 0.72 : Num.sum(0.3, Num.multiply(link.radius, 1.4))
}

/** A stable 0..996 number per link, for rare seeded dressing. */
export function linkSeed(id: string) {
	let seed = 11
	for (let i = 0; i < id.length; i = Num.increment(i))
		seed = Num.remainder(Num.sum(Num.multiply(seed, 31), codeUnitAt(id, i)), 997)
	return seed
}

export function factoryTransport(scope: Scope, props: TransportProps): THREE.Group {
	const { link, palette, dimmed, stations } = props
	const width = beltWidth(link)
	const size = link.kind === "conveyor" ? 0.394 : Num.ReducerMax.combine(0.22, Num.multiply(width, 0.59))
	const seed = linkSeed(link.id)
	const ink = beltInk(link.edge.errorRate, palette)
	const recede = (color: string) => (dimmed ? dim(color, palette.paper, 0.82) : color)
	const busy = THREE.MathUtils.clamp(
		Num.divideUnsafe(Math.log10(Num.increment(link.edge.callsPerSecond)), 3),
		0,
		1,
	)
	const speed = Num.divideUnsafe(
		Num.sum(0.8, Num.multiply(busy, 0.86)),
		Num.sum(1, Num.divideUnsafe(link.edge.avgLatencyMs, 1300)),
	)
	// One odometer drives both the slats and every piece of cargo on this run.
	const distance = { value: 0 }
	scope.frames.push((delta) => {
		if (props.running())
			distance.value = Num.sum(distance.value, Num.multiply(Num.ReducerMin.combine(0.05, delta), speed))
	})
	return group({}, [
		beltDeck(props, width, distance),
		Arr.map(stations, (end) => transferTable(scope, props, end)),
		Num.remainder(seed, 6) === 0 &&
			link.curve.getLength() > 7 &&
			coveredSpan(scope, {
				curve: link.curve,
				width,
				ink: recede(ink),
				roof: recede(palette.gifts[0] ?? palette.trunk),
			}),
		Num.remainder(seed, 5) === 2 && lanternPost(scope, { link, width, seed, palette, recede }),
		link.edge.callsPerSecond > 0 && !dimmed && parcels(scope, props, size, distance, seed),
	])
}
