import { Number as Num, Array as Arr } from "effect"
import * as THREE from "three"
import { beltInk, dim, fade, type InkPalette } from "./appearance"
import { beltGeometry, type BeltSpan, type BeltStyle, type FactoryLink } from "./factory-routing"
import { millwork } from "./millwork"
import { group, type Scope, type Running, type Vec3 } from "./kit"

export interface TransportProps {
	readonly link: FactoryLink
	readonly span: BeltSpan
	readonly running: Running
	readonly active: boolean
	readonly dimmed: boolean
	readonly palette: InkPalette
	readonly stations: readonly number[]
	readonly cargo: ReadonlyArray<readonly [BeltStyle, number]>
}

const vertexShader = `
	attribute vec2 band;
	varying float strip,sideHeight;
	varying vec2 belt;
	void main(){
		belt=uv;
		strip=band.x;
		sideHeight=band.y;
		gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
	}
`

// A single draw includes stationary ironwork, the moving surface and
// directional stencils. Filter the fine slat seams out at island scale.
const fragmentShader = `
	varying float strip,sideHeight;
	varying vec2 belt;
	uniform float distanceRun, halfWidth, pitch;
	uniform vec3 rail,shadow,deck,trim,mark,ink;
	uniform bool freight,mail,sap,broken;
	void main(){
		float x=abs(belt.x);
		float y=belt.y-distanceRun;
		float u=x/(halfWidth-.06);
		float pixel=max(fwidth(y),.001);
		float grain=smoothstep(.02,.16,pixel);
		float phase=fract(y/pitch);
		float fine=1.-grain;
		vec3 paint=mix(shadow,rail,.42*smoothstep(-.105,-.054,sideHeight));
		float edging=1.-smoothstep(.0,.015+fwidth(sideHeight),abs(sideHeight+.062));
		paint=mix(paint,ink,.56*fine*edging);
		if(strip>1.5){
			// Rounded rollers on the freight line, cedar slats on calls,
			// blue enamel pans for sap and canvas for outgoing post.
			float seam=1.-smoothstep(.0,.13+pixel/pitch,min(phase,1.-phase));
			float highlight=smoothstep(.06,.22,phase)*(1.-smoothstep(.22,.37,phase));
			paint=deck;
			if(freight){
				paint=mix(deck,trim,.56*sqrt(max(0.,1.-pow(abs(phase*2.-1.),2.))));
				paint=mix(paint,ink,.68*seam*fine);
			}else{
				paint=mix(deck,trim,(sap?.22:.09)*highlight*fine);
				paint=mix(paint,shadow,(sap?.29:.46)*seam*fine);
			}
			paint=mix(paint,shadow,.48*smoothstep(.78,1.,u));
			float arrow=abs(mod(y+.135*u+.78,1.56)-.78);
			float chevron=(1.-smoothstep(.025,.055+pixel,arrow))*(1.-smoothstep(.55,.75,u));
			paint=mix(paint,mark,chevron*(1.-.6*grain));
		}else if(strip>.5){
			paint=rail;
			if(mail)paint=mix(rail,trim,step(.53,fract((belt.y+belt.x*.6)/.36))*.87*fine);
			if(broken)paint=mix(rail,shadow,step(.61,fract((belt.y+belt.x)/.31))*.79*fine);
			float rim=1.-smoothstep(.0,.016+fwidth(x),halfWidth-x);
			paint=mix(paint,ink,rim*.68*fine);
		}
		gl_FragColor=vec4(paint,1.);
		#include <colorspace_fragment>
	}`

function beltFinish({ link, palette: p, active, dimmed }: TransportProps) {
	const recede = (color: string) => (dimmed ? dim(color, p.paper, 0.81) : color)
	const style = link.style
	const freight = style === "freight",
		sap = style === "sap",
		mail = style === "post"
	const rail = beltInk(link.edge.errorRate, p)
	const broken = rail !== p.ink
	const trim = freight ? p.kraft : sap ? fade(p.water, p.tape, 0.34) : p.tape
	const frame = freight
		? p.iron
		: sap
			? fade(p.water, p.iron, 0.56)
			: mail
				? (p.gifts[0] ?? p.trunk)
				: p.trunk
	const tread = freight
		? fade(p.stone, p.iron, 0.5)
		: sap
			? fade(p.water, p.iron, 0.41)
			: mail
				? p.tape
				: p.belt
	return {
		freight,
		sap,
		mail,
		broken,
		rail: recede(broken ? rail : active ? p.selected : frame),
		ink: recede(p.ink),
		trim: recede(trim),
		light: recede(p.glow),
		wood: recede(p.trunk),
		brass: recede(p.kraft),
		iron: recede(p.iron),
		shadow: recede(fade(p.ink, frame, 0.34)),
		deck: recede(active ? p.kraft : tread),
		mark: recede(active ? p.tape : mail || freight ? p.ink : fade(p.ink, tread, 0.14)),
	}
}

/** Clamped ties, brass bolt heads and end rollers. They stay put while
 * the moving slats pass underneath the shoes. */
function fittings({ link, span }: TransportProps, width: number, f: ReturnType<typeof beltFinish>) {
	const { curve } = link
	const length = curve.getLength()
	return millwork(f, ({ box, drum }) => {
		const count = Num.ReducerMax.combine(
			1,
			Num.round(Num.divideUnsafe(length, f.freight ? 0.84 : 1.28), 0),
		)
		for (let i = 0; i <= count; i = Num.increment(i)) {
			const end = i === 0 || i === count
			if ((i === 0 && !span.inlet) || (i === count && !span.outlet)) continue
			const lip = Num.ReducerMin.combine(Num.divideUnsafe(0.074, length), 0.23)
			const t = i === 0 ? lip : i === count ? Num.subtract(1, lip) : Num.divideUnsafe(i, count)
			const p = curve.getPointAt(t),
				v = curve.getTangentAt(t)
			const angle = Math.atan2(v.x, v.z)
			const rot: Vec3 = [0, angle, 0]
			const at = (x: number, y: number): Vec3 => [
				Num.sum(p.x, Num.multiply(Math.cos(angle), x)),
				Num.sum(p.y, y),
				Num.subtract(p.z, Num.multiply(Math.sin(angle), x)),
			]
			// Trestles land on the terraces or the meadow. Leave the entire
			// channel below each crossing clear for the lower cargo stream.
			const clear = Arr.every(
				span.crossings,
				(q) => Math.hypot(Num.subtract(p.x, q.x), Num.subtract(p.z, q.z)) > 0.64,
			)
			const trestle = !end && clear && (p.y < 0.34 || Num.remainder(i, 2) === 1 || Math.abs(v.y) > 0.05)
			const reach = Num.subtract(Num.divideUnsafe(width, 2), 0.021)
			box(at(0, -0.091), [Num.sum(width, 0.086), 0.103, end ? 0.186 : 0.12], f.shadow, rot)
			for (const side of [-1, 1]) {
				const x = Num.multiply(reach, side)
				box(at(x, -0.018), [0.108, 0.178, end ? 0.18 : 0.105], f.iron, rot)
				box(at(x, 0.078), [0.102, 0.031, end ? 0.156 : 0.105], end ? f.brass : f.rail, rot)
				drum(at(x, 0.104), end ? 0.036 : 0.024, 0.022, f.trim)
				if (trestle) {
					const h = Num.sum(p.y, 0.15)
					box(
						at(x, Num.subtract(Num.divideUnsafe(-h, 2), 0.055)),
						[0.095, Num.subtract(h, 0.097), 0.103],
						f.wood,
						rot,
					)
					if (h > 0.45) {
						box(at(x, Num.sum(-h, 0.065)), [0.157, 0.13, 0.171], f.iron, rot)
						box(at(x, -0.203), [0.127, 0.059, 0.145], f.brass, rot)
					}
				}
			}
			if (trestle && p.y > 1.15) {
				const bays = Math.ceil(Num.divideUnsafe(Num.subtract(p.y, 0.2), 1.35))
				const rise = Num.divideUnsafe(Num.subtract(p.y, 0.2), bays)
				const diagonal = Math.hypot(Num.multiply(reach, 2), rise)
				const lean = Math.atan2(Num.multiply(reach, 2), rise)
				for (let j = 0; j < bays; j = Num.increment(j)) {
					const y = Num.subtract(-0.2, Num.multiply(j, rise))
					box(at(0, y), [width, 0.06, 0.08], f.shadow, rot)
					for (const side of [-1, 1]) {
						box(
							at(0, Num.subtract(y, Num.divideUnsafe(rise, 2))),
							[0.057, diagonal, 0.065],
							f.wood,
							[0, angle, Num.multiply(side, lean)],
						)
					}
				}
			}
			if (end) {
				// Loading mouths sit on the edge of the pad. A brass sill, a
				// timber lintel and a pair of copper shoes frame the moving cargo.
				const h = f.freight ? 0.356 : f.mail ? 0.251 : 0.41
				box(at(0, 0.01), [Num.subtract(width, 0.15), 0.032, 0.097], f.brass, rot)
				for (const side of [-1, 1]) {
					box(
						at(Num.multiply(side, reach), Num.divideUnsafe(h, 2)),
						[0.085, h, 0.135],
						f.shadow,
						rot,
					)
					box(
						at(Num.multiply(side, reach), Num.subtract(h, 0.052)),
						[0.095, 0.055, 0.162],
						f.brass,
						rot,
					)
				}
				box(at(0, h), [Num.sum(width, 0.095), 0.074, 0.214], f.wood, rot, true)
				box(at(0, Num.sum(h, 0.053)), [Num.sum(width, 0.122), 0.035, 0.231], f.rail, rot)
				box(at(0, Num.sum(h, 0.081)), [0.128, 0.042, 0.098], f.light, rot)
			}
		}
	})
}

export function beltDeck(props: TransportProps, width: number, distanceRun: THREE.IUniform<number>) {
	const { link, span } = props
	const f = beltFinish(props)
	const color = (tone: string) => ({ value: new THREE.Color(tone) })
	const paint = new THREE.ShaderMaterial({
		vertexShader,
		fragmentShader,
		side: THREE.DoubleSide,
		uniforms: {
			distanceRun,
			halfWidth: { value: Num.divideUnsafe(width, 2) },
			pitch: { value: f.freight ? 0.18 : f.sap ? 0.312 : 0.156 },
			shadow: color(f.shadow),
			ink: color(f.ink),
			rail: color(f.rail),
			deck: color(f.deck),
			trim: color(f.trim),
			mark: color(f.mark),
			freight: { value: f.freight },
			sap: { value: f.sap },
			mail: { value: f.mail },
			broken: { value: f.broken },
		},
	})
	return [new THREE.Mesh(beltGeometry(link.curve, width, span), paint), fittings(props, width, f)]
}

/** A rotary transfer table with a fixed iron bed and a turning brass spider. */
export function transferTable(scope: Scope, props: TransportProps, end: number) {
	const p = props.link.curve.getPointAt(end)
	const f = beltFinish(props)
	const base = millwork(f, ({ drum, box }) => {
		drum([0, Num.subtract(Num.divideUnsafe(-p.y, 2), 0.104), 0], 0.22, Num.sum(p.y, 0.09), f.wood)
		drum([0, -0.06, 0], 0.492, 0.166, f.shadow, "y", true)
		drum([0, 0.021, 0], 0.46, 0.052, f.brass)
		drum([0, 0.046, 0], 0.383, 0.033, f.iron)
		for (let i = 0; i < 8; i = Num.increment(i)) {
			const a = Num.divideUnsafe(Num.multiply(Num.sum(i, 0.5), Math.PI), 4)
			const x = Num.multiply(0.424, Math.sin(a)),
				z = Num.multiply(0.424, Math.cos(a))
			box([x, 0.061, z], [0.067, 0.03, 0.067], f.trim, [0, a, 0])
		}
	})
	const table = millwork(f, ({ box, drum }) => {
		drum([0, 0.079, 0], 0.323, 0.054, f.rail)
		for (let i = 0; i < 12; i = Num.increment(i)) {
			const a = Num.divideUnsafe(Num.multiply(i, Math.PI), 6)
			box(
				[Num.multiply(0.309, Math.sin(a)), 0.092, Num.multiply(0.309, Math.cos(a))],
				[0.056, 0.054, 0.072],
				f.brass,
				[0, a, 0],
			)
		}
		for (let i = 0; i < 6; i = Num.increment(i)) {
			const a = Num.divideUnsafe(Num.multiply(i, Math.PI), 3)
			box(
				[Num.multiply(0.216, Math.sin(a)), 0.118, Num.multiply(0.216, Math.cos(a))],
				[0.081, 0.036, 0.189],
				f.brass,
				[0, a, 0],
			)
		}
		drum([0, 0.131, 0], 0.134, 0.066, f.shadow)
		drum([0, 0.185, 0], 0.081, 0.067, f.light)
	})
	scope.frames.push((delta) => {
		if (props.running())
			table.rotation.y = Num.subtract(
				table.rotation.y,
				Num.multiply(Num.ReducerMin.combine(0.05, delta), 1.24),
			)
	})
	return group({ position: [p.x, p.y, p.z] }, [base, table])
}
