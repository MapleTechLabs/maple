import { ceil } from "@maple/math"
import * as THREE from "three"
import { Number as Num, Context, Random, Array as Arr, Option } from "effect"
import { aircraft } from "./aircraft"
import { advance, dispatch, takeOff, type Stop, type Steering, DELIVERIES } from "./flight"
import { disposeTree } from "./kit"
import { flightCamera, type Size } from "./camera"
import type { FlightPhase } from "../scene3d"
import type { SpatialLayout } from "./spatial-layout"
import type { Topology3D } from "./types"

const liveRandom = Context.get(Context.empty(), Random.Random)

const RECORD_KEY = "maple.air.best.v1"
const arrowKeys = new Set(["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "KeyW", "KeyS", "KeyD", "KeyA"])

/** The flight has its own clock and input. Only phase changes go to Effect UI.
 * Like the machine signs, the fast-changing instruments are written here. */
export function flightDeck(
	canvas: HTMLCanvasElement,
	root: Element,
	renderer: THREE.WebGLRenderer,
	change: (phase: FlightPhase) => void,
) {
	const craft = aircraft()
	const backdrop = new THREE.WebGLRenderTarget(1, 1, { samples: 4 })
	backdrop.texture.colorSpace = THREE.SRGBColorSpace
	craft.scene.background = backdrop.texture
	const keys = new Set<string>()
	const steer: Steering = { axis: { x: 0, y: 0 }, target: null }
	let phase: FlightPhase = "ready"
	let last = 0
	let size: Size = { width: 0, height: 0 }
	let stops: Stop[] = []
	let flight = takeOff(size)
	let best = 0
	let audio: AudioContext | null = null
	const instruments = new Map<string, HTMLElement>()
	const instrument = (name: string) => {
		const existing = instruments.get(name)
		if (existing?.isConnected) return existing
		const element = root.querySelector<HTMLElement>(`[data-air="${name}"]`)
		if (element) instruments.set(name, element)
		return element
	}
	const readout = (name: string, text: string) => {
		const element = instrument(name)
		if (element && element.textContent !== text) element.textContent = text
	}
	const saved = Option.getOrNull(Option.liftThrowable(() => Number(localStorage.getItem(RECORD_KEY)))())
	if (saved !== null && Number.isSafeInteger(saved) && saved > 0) best = saved
	const bonus = { age: 1, x: 0, y: 0, text: "" }
	const clear = () => {
		keys.clear()
		steer.target = null
	}
	const pause = () => {
		clear()
		if (phase === "playing") {
			phase = "paused"
			change(phase)
		}
	}
	// A click on Pause or Exit blurs the canvas before the button's click.
	// Let that button own the transition so the two events cannot race.
	const leaveCanvas = (event: FocusEvent) => {
		clear()
		if (event.relatedTarget instanceof Element && root.contains(event.relatedTarget)) return
		pause()
	}
	const key = (e: KeyboardEvent) => {
		if (e.metaKey || e.ctrlKey || e.altKey) return
		if (e.code === "Escape") {
			e.preventDefault()
			e.stopPropagation()
			if (e.type === "keydown" && !e.repeat) {
				if (phase === "playing") pause()
				else change(null)
			}
			return
		}
		if (phase !== "playing" || !arrowKeys.has(e.code)) return
		e.preventDefault()
		e.stopPropagation()
		if (e.type === "keydown") {
			keys.add(e.code)
			steer.target = null
		} else keys.delete(e.code)
	}
	const pointer = (e: PointerEvent) => {
		if (phase !== "playing" || !e.isPrimary || (e.buttons & 1) === 0) return
		canvas.focus({ preventScroll: true })
		if (e.type === "pointerdown") canvas.setPointerCapture(e.pointerId)
		const rect = canvas.getBoundingClientRect()
		steer.target = { x: Num.subtract(e.clientX, rect.left), y: Num.subtract(e.clientY, rect.top) }
	}
	const chime = (notes: number[]) => {
		if (!audio) return
		const context = audio
		Arr.forEach(notes, (frequency, i) => {
			const voice = context.createOscillator()
			const volume = context.createGain()
			const at = Num.sum(context.currentTime, Num.multiply(0.07, i))
			voice.frequency.value = frequency
			volume.gain.setValueAtTime(0.001, at)
			volume.gain.exponentialRampToValueAtTime(0.05, Num.sum(at, 0.012))
			volume.gain.exponentialRampToValueAtTime(0.001, Num.sum(at, 0.24))
			voice.connect(volume).connect(context.destination)
			voice.start(at)
			voice.stop(Num.sum(at, 0.25))
		})
	}
	const setPhase = (next: FlightPhase, sound: boolean) => {
		if (sound && !audio && typeof AudioContext !== "undefined") {
			audio = Option.getOrNull(Option.liftThrowable(() => new AudioContext())())
		} else if (!sound && audio) {
			void audio.close()
			audio = null
		}
		if (
			next !== "playing" &&
			document.hasFocus() &&
			(document.activeElement === canvas || document.activeElement === document.body)
		)
			instrument("launch")?.focus({ preventScroll: true })
		if (next === phase) return
		if (next === "playing") {
			if (phase !== "paused") {
				bonus.age = 1
				flight = takeOff(size)
				dispatch(flight, stops, size, liveRandom.nextDoubleUnsafe())
				chime([440, 660, 880])
			}
			last = performance.now()
			canvas.focus({ preventScroll: true })
		}
		phase = next
		clear()
	}
	canvas.addEventListener("keydown", key)
	canvas.addEventListener("keyup", key)
	canvas.addEventListener("blur", leaveCanvas)
	canvas.addEventListener("pointerdown", pointer)
	canvas.addEventListener("pointermove", pointer)
	window.addEventListener("blur", pause)
	const paint = (
		now: number,
		dimensions: Size,
		world: THREE.Scene,
		base: THREE.OrthographicCamera,
		layout: SpatialLayout,
		topology: Topology3D,
		motion: boolean,
	) => {
		const { width, height } = dimensions
		if (width <= 0 || height <= 0) return
		if (size.width !== width || size.height !== height) {
			if (size.width > 0) {
				const sx = Num.divideUnsafe(width, size.width),
					sy = Num.divideUnsafe(height, size.height)
				for (const p of [flight.plane, ...flight.route]) {
					p.x = Num.multiply(p.x, sx)
					p.y = Num.multiply(p.y, sy)
				}
				steer.target = null
			}
			size = dimensions
			const camera = flightCamera(base, layout, size)
			backdrop.setSize(canvas.width, canvas.height)
			renderer.setRenderTarget(backdrop)
			renderer.render(world, camera)
			renderer.setRenderTarget(null)
			const projected = new THREE.Vector3()
			stops = Arr.flatMap(topology.nodes, (node) => {
				const at = layout.positions.get(node.id)
				if (!at) return []
				projected.set(...at).project(camera)
				return [
					{
						id: node.id,
						label: node.label,
						x: Num.divideUnsafe(Num.multiply(Num.sum(1, projected.x), width), 2),
						y: THREE.MathUtils.clamp(
							Num.subtract(
								Num.divideUnsafe(Num.multiply(Num.subtract(1, projected.y), height), 2),
								15,
							),
							90,
							Num.subtract(height, 78),
						),
					},
				]
			})
			if (flight.route.length > 0) {
				const stop = Arr.findFirst(stops, (s) => s.id === flight.stop.id)
				if (Option.isSome(stop)) Object.assign(flight.stop, stop.value)
			}
			if (phase === "playing" && flight.route.length === 0) {
				flight = takeOff(size)
				dispatch(flight, stops, size, liveRandom.nextDoubleUnsafe())
			}
		}
		const delta = Num.ReducerMax.combine(0, Num.divideUnsafe(Num.subtract(now, last), 1000))
		last = now
		if (phase === "playing") {
			const down = (a: string, b: string) => Number(keys.has(a) || keys.has(b))
			steer.axis.x = Num.subtract(down("KeyD", "ArrowRight"), down("KeyA", "ArrowLeft"))
			steer.axis.y = Num.subtract(down("KeyS", "ArrowDown"), down("KeyW", "ArrowUp"))
			const score = flight.score
			bonus.age = Num.sum(bonus.age, delta)
			const hit = advance(flight, steer, size, delta)
			if (hit) {
				if (hit !== "lost") {
					craft.burst(flight.plane)
					Object.assign(bonus, flight.plane, {
						age: 0,
						text: `${hit === "delivery" ? "Delivered  " : ""}+${Num.subtract(flight.score, score)}`,
					})
				}
				if (hit === "delivery") {
					chime([660, 880, 1320])
					dispatch(flight, stops, size, liveRandom.nextDoubleUnsafe())
				} else if (hit === "ring") chime([Num.multiply(440, 2 ** Num.divideUnsafe(flight.streak, 5))])
				else {
					phase = hit
					chime(hit === "won" ? [523, 659, 784, 1046, 1318] : [392, 330, 262])
					if (flight.score > best) {
						best = flight.score
						Option.liftThrowable(() => localStorage.setItem(RECORD_KEY, String(best)))()
					}
					change(hit)
				}
			}
		}
		const cover = phase !== "playing"
		craft.draw(flight, size, Num.ReducerMin.combine(delta, 0.05), cover, motion && phase !== "paused")
		renderer.render(craft.scene, craft.camera)
		const next = instrument("next")
		const checkpoint = flight.route[flight.gate]
		if (next && checkpoint) {
			next.style.transform = `translate3d(${checkpoint.x}px,${checkpoint.y}px,0)`
		}
		const points = instrument("points")
		if (points) {
			readout("points", bonus.age < 0.7 ? bonus.text : "")
			points.style.transform = `translate3d(${bonus.x}px,${Num.subtract(Num.subtract(bonus.y, 42), motion ? Num.multiply(bonus.age, 28) : 0)}px,0) translate(-50%,-50%)`
		}
		if (!cover) readout("time", `${ceil(flight.time)}s`)
		readout("score", String(flight.score))
		readout("record", String(best))
		readout("streak", `×${Num.ReducerMax.combine(1, flight.streak)}`)
		readout("route", `${flight.delivered}/${DELIVERIES}`)
		readout("destination", flight.stop.label)
	}
	return {
		paint,
		setPhase,
		dispose: () => {
			canvas.removeEventListener("keydown", key)
			canvas.removeEventListener("keyup", key)
			canvas.removeEventListener("blur", leaveCanvas)
			canvas.removeEventListener("pointerdown", pointer)
			canvas.removeEventListener("pointermove", pointer)
			window.removeEventListener("blur", pause)
			void audio?.close()
			backdrop.dispose()
			disposeTree(craft.scene)
		},
	}
}
