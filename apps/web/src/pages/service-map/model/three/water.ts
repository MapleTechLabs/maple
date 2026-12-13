import * as Num from "effect/Number"
import { PI, ceil, cos, floor as mathFloor, imul, sin as mathSin, sqrt } from "@maple/math"
import * as THREE from "three"
import { anchorage, SEA, shoreline } from "./coast"
import type { Meadow } from "./maple-scenery-field"
import { group, type Running, type Scope } from "./kit"

const REEF = 9

/** Distance to the actual beach segments, in world units. Bake it once when
 * the island changes. Only visit texels within the shallow shelf of each edge. */
export function shoreField(meadow: Meadow) {
	const extent = Num.sum(Num.sum(Num.ReducerMax.combineAll(meadow.radii), REEF), 2)
	const size = THREE.MathUtils.clamp(ceil(Num.multiply(extent, 20)), 256, 1024)
	const scale = Num.divideUnsafe(size, Num.multiply(2, extent))
	const data = new Uint8Array(Num.multiply(size, size)).fill(255)
	const texel = (n: number) => mathFloor(Num.multiply(Num.sum(n, extent), scale))
	const world = (i: number) => Num.subtract(Num.divideUnsafe(Num.sum(i, 0.5), scale), extent)
	let [ax, az] = shoreline(meadow, 0)
	for (let k = 1; k <= meadow.count; k = Num.increment(k)) {
		const [bx, bz] = shoreline(meadow, k)
		const dx = Num.subtract(bx, ax),
			dz = Num.subtract(bz, az)
		const length2 = Num.sum(Num.multiply(dx, dx), Num.multiply(dz, dz))
		const x0 = texel(Num.subtract(Num.subtract(Num.ReducerMin.combine(ax, bx), meadow.cx), REEF)),
			x1 = texel(Num.sum(Num.subtract(Num.ReducerMax.combine(ax, bx), meadow.cx), REEF))
		const z0 = texel(Num.subtract(Num.subtract(Num.ReducerMin.combine(az, bz), meadow.cz), REEF)),
			z1 = texel(Num.sum(Num.subtract(Num.ReducerMax.combine(az, bz), meadow.cz), REEF))
		for (let row = z0; row <= z1; row = Num.increment(row)) {
			const z = Num.subtract(Num.sum(world(row), meadow.cz), az)
			for (let col = x0; col <= x1; col = Num.increment(col)) {
				const x = Num.subtract(Num.sum(world(col), meadow.cx), ax)
				const t = THREE.MathUtils.clamp(
					Num.divideUnsafe(Num.sum(Num.multiply(dx, x), Num.multiply(dz, z)), length2),
					0,
					1,
				)
				const distance = sqrt(
					Num.sum(
						Num.subtract(x, Num.multiply(t, dx)) ** 2,
						Num.subtract(z, Num.multiply(t, dz)) ** 2,
					),
				)
				const index = Num.sum(Num.multiply(row, size), col)
				data[index] = Num.ReducerMin.combine(
					data[index] ?? 255,
					Num.round(Num.divideUnsafe(Num.multiply(distance, 255), REEF), 0),
				)
			}
		}
		ax = bx
		az = bz
	}
	const texture = new THREE.DataTexture(data, size, size, THREE.RedFormat)
	texture.minFilter = texture.magFilter = THREE.LinearFilter
	texture.needsUpdate = true
	return { texture, extent }
}

/** Integer wave vectors wrap at both boundaries. Spread the long swells
 * across several headings so a single wave never dominates the surface. */
const WAVE_SIZE = 256
function makeWaves() {
	const size = WAVE_SIZE
	const data = new Uint8Array(Num.multiply(Num.multiply(size, size), 4))
	const waves = [
		[1, 4, 0.22],
		[-1, 5, 0.2],
		[0, 7, 0.21],
		[3, 7, 0.17],
		[-2, 9, 0.19],
		[2, 12, 0.16],
		[-3, 11, 0.18],
		[4, 18, 0.2],
		[-7, 21, 0.16],
		[10, 32, 0.12],
		[-5, 42, 0.08],
		[15, 49, 0.07],
	] as const
	// The spare channel is a deterministic noise lattice. Its samples are
	// independent of the wave phases, so calm patches can cross the crests.
	let seed = 0x4d61706c
	const phase = Num.divideUnsafe(Num.multiply(2, PI), size)
	for (let i = 0; i < Num.multiply(size, size); i = Num.increment(i)) {
		const u = Num.multiply(Num.remainder(i, size), phase),
			v = Num.multiply(mathFloor(Num.divideUnsafe(i, size)), phase)
		let x = 0,
			y = 0,
			h = 0
		for (const [a, b, w] of waves) {
			const angle = Num.sum(
				Num.sum(Num.sum(Num.multiply(u, a), Num.multiply(v, b)), a),
				Num.multiply(Num.multiply(b, b), 0.37),
			)
			const slope = Num.multiply(w, cos(angle))
			x = Num.sum(x, Num.divideUnsafe(Num.multiply(slope, a), b))
			y = Num.sum(y, slope)
			h = Num.sum(h, Num.divideUnsafe(Num.multiply(Num.multiply(mathSin(angle), w), 4), b))
		}
		data[Num.multiply(4, i)] = Num.sum(128, THREE.MathUtils.clamp(Num.multiply(x, 191), -127, 127))
		data[Num.increment(Num.multiply(4, i))] = Num.sum(
			128,
			THREE.MathUtils.clamp(Num.multiply(y, 93), -127, 127),
		)
		data[Num.sum(Num.multiply(4, i), 2)] = Num.sum(
			128,
			THREE.MathUtils.clamp(Num.multiply(h, 235), -127, 127),
		)
		seed = Num.sum(imul(seed, 1664525), 1013904223) >>> 0
		data[Num.sum(Num.multiply(4, i), 3)] = seed >>> 24
	}
	return data
}

let slopes: Uint8Array<ArrayBuffer> | undefined
function waveSlopes() {
	const texture = new THREE.DataTexture((slopes ??= makeWaves()), WAVE_SIZE, WAVE_SIZE)
	texture.wrapS = texture.wrapT = THREE.RepeatWrapping
	texture.generateMipmaps = true
	texture.minFilter = THREE.LinearMipmapLinearFilter
	texture.magFilter = THREE.LinearFilter
	texture.needsUpdate = true
	return texture
}

const vertexShader = `
	varying vec2 world;
	void main(){
		world=vec2(position.x,-position.y);
		gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
	}`

const fragmentShader = `
	varying vec2 world;
	uniform sampler2D beach, waves, reflection;
	uniform float extent, time, reef;
	uniform vec2 boat;
	uniform vec3 deep, surface, shallows, foam, glint;

	// Interpolate four wind samples with one bilinear read. Each cell covers
	// several world units, much larger than an individual wave.
	float wind(vec2 cell){
		vec2 f=fract(cell);
		vec2 uv=(floor(cell)+smoothstep(0.,1.,f)+.5)/vec2(textureSize(waves,0));
		return texture2D(waves,uv).a-.5;
	}

	void main(){
		// In the isometric view the wind blows across the screen diagonal.
		vec2 p=vec2(world.x-world.y,world.x+world.y)*0.707107;
		float dist=texture2D(beach,0.5+world/(2.*extent)).r*reef;
		// Wind fronts bend long swells. Smaller gusts drift across them,
		// changing the direction and strength of the short chop independently.
		vec2 drift=p+vec2(-.11,.18)*time;
		float front=wind(mat2(.037,.021,-.015,.051)*drift+16.7);
		float gust=wind(mat2(.067,-.062,.044,.103)*drift+front*.58+8.3);
		float breeze=wind(vec2(.165,.23)*drift+vec2(gust,-front)*.52+23.4);
		vec2 bend=vec2(4.2*front+1.6*gust,3.8*gust+2.6*front+.56*breeze);
		vec3 swell=texture2D(waves,(p+bend)/19.+time*vec2(.007,-.021)).rgb-.5;
		vec2 crosswind=mat2(1.,-.32,.26,1.)*p-bend.yx*.46;
		vec3 chop=texture2D(waves,crosswind/8.7+time*vec2(-.026,.018)).rgb-.5;
		vec3 fine=texture2D(waves,(p+.24*bend)/4.7-time*vec2(.016,.03)).rgb-.5;
		float rough=smoothstep(-.36,.38,gust+.65*breeze-.33*front);
		vec2 slope=swell.xy*(.74+.28*rough)+chop.xy*(.34+.42*rough)+fine.xy*(.14+.24*rough);
		float height=swell.z+.35*chop.z;
		float swellLight=(height+.62*slope.y)*(.63+.46*rough);
		float depth=dist+.48*height+1.6*breeze+.88*gust;
		float light=.41+.49*front-.21*gust+.14*breeze+.26*swellLight;
		vec3 sea=mix(deep,surface,clamp(light,0.,1.));
		sea=mix(sea,shallows,(1.-smoothstep(.0,7.5,depth))*(.8+.21*swellLight));
		// Keep the glints aligned to the light, broken into uneven clusters.
		sea*=.81+.16*smoothstep(-.25,-.2,swellLight)+.17*smoothstep(.15,.21,swellLight);
		float across=(p.x+extent*.35+height*4.+bend.x*1.6)/(extent*(.16+.11*gust));
		float track=exp(-across*across);
		float shine=smoothstep(.33-.16*track,.42-.12*track,slope.y-.55*abs(slope.x));
		sea=mix(sea,glint,shine*(.16+.59*track)*(.65+.4*rough));
		// The underside view maps directly to this plane. Split its reflection
		// into short strokes rather than leaving a perfect mirror.
		vec2 uv=.5+vec2(p.x,p.y*.5)/(2.*extent);
		uv+=(slope*vec2(.7,1.3)+fine.xy*.23)/extent;
		vec4 mirror=texture2D(reflection,uv);
		float reflected=clamp(.65-slope.y*.85,.14,.82);
		sea=sea*(1.-mirror.a*reflected)+mirror.rgb*reflected*.52;
		// Swash lapping at the beach, then two trailing lines of broken surf.
		float wash=.23+.1*sin(time*1.55+p.x*.72)+.28*height+.13*chop.y;
		float aa=max(.03,fwidth(dist));
		float edge=1.-smoothstep(wash-aa,wash+aa,dist);
		float phase=dist*.48+time*.21+height*.19;
		float line=abs(fract(phase)-.5);
		float breaker=(1.-smoothstep(.016,.024+aa*.5,line))*smoothstep(-.1,.2,chop.z+fine.y);
		float surf=max(edge*.9,breaker*(1.-smoothstep(.2,4.6,dist))*.84);
		// Short reflected wavelets around the moored hull.
		vec2 local=world-boat;
		float wake=length(vec2(dot(local,vec2(.896,-.444))*.48,dot(local,vec2(.444,.896))));
		float ripple=abs(fract(wake*2.8-time*.48+chop.y*.3)-.5);
		float ring=(1.-smoothstep(.035,.075+aa,ripple))*(1.-smoothstep(.46,1.42,wake));
		sea=mix(sea,foam,max(surf,ring*smoothstep(-.12,.24,slope.y)*.76));
		gl_FragColor=vec4(sea,1.);
		#include <colorspace_fragment>
	}`

/** Orthographic projection keeps the reflection independent of pan and zoom.
 * Render only the merged shore and boat once, from below the waterline. */
export function sea(
	scope: Scope,
	meadow: Meadow,
	night: boolean,
	running: Running,
	coast: THREE.Group,
	inland: ReturnType<typeof inlandSurface>,
) {
	const [x, z] = anchorage(meadow)
	const { texture, extent } = shoreField(meadow)
	const waves = waveSlopes()
	scope.textures.set("shore", texture)
	scope.textures.set("waves", waves)
	const time = { value: 0 }
	scope.frames.push((delta) => {
		if (running()) time.value = Num.sum(time.value, Num.ReducerMin.combine(delta, 0.05))
	})
	const mirror = new THREE.WebGLRenderTarget(1024, 1024)
	const color = (day: string, dusk: string) => ({ value: new THREE.Color(night ? dusk : day) })
	const material = new THREE.ShaderMaterial({
		uniforms: {
			time,
			boat: { value: new THREE.Vector2(Num.subtract(x, meadow.cx), Num.subtract(z, meadow.cz)) },
			extent: { value: extent },
			reef: { value: REEF },
			beach: { value: texture },
			waves: { value: waves },
			reflection: { value: mirror.texture },
			deep: color("#23659f", "#0c1a39"),
			surface: color("#339fd0", "#1e527b"),
			shallows: color("#55e6cb", "#238585"),
			foam: color("#f8ffec", "#8fdbdb"),
			glint: color("#fffbd7", "#aee6ff"),
		},
		vertexShader,
		fragmentShader,
	})
	material.addEventListener("dispose", () => mirror.dispose())
	const water = new THREE.Mesh(new THREE.PlaneGeometry(2000, 2000), material)
	water.rotation.x = Num.divideUnsafe(-PI, 2)
	water.position.set(meadow.cx, SEA, meadow.cz)
	water.onBeforeRender = (renderer) => {
		water.onBeforeRender = () => {}
		const camera = new THREE.OrthographicCamera(-extent, extent, extent, -extent, 0.1, 1000)
		camera.position.set(
			Num.sum(meadow.cx, 200),
			Num.subtract(SEA, Num.multiply(200, sqrt(Num.divideUnsafe(2, 3)))),
			Num.sum(meadow.cz, 200),
		)
		camera.lookAt(meadow.cx, SEA, meadow.cz)
		const previous = renderer.getRenderTarget()
		renderer.setRenderTarget(mirror)
		renderer.render(coast, camera)
		renderer.setRenderTarget(previous)
	}
	return group({}, [water, inland.build(material.uniforms)])
}

/** The stream carries its own coordinates around bends. Across each strip
 * bank goes from -1 to 1, and downstream distance advances in world units.
 * The lake uses a radial fan with no current. */
export function inlandSurface() {
	const positions: number[] = [],
		channel: number[] = []
	const lake = (triangles: number[]) => {
		positions.push(...triangles)
		channel.push(0, -1, 1, -1, 1, -1)
	}
	const stream = (triangles: number[], a: number, b: number) => {
		positions.push(...triangles)
		channel.push(-1, a, 1, a, -1, b, -1, b, 1, a, 1, b)
	}
	const build = (uniforms: THREE.ShaderMaterial["uniforms"]) => {
		const geometry = new THREE.BufferGeometry()
		geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3))
		geometry.setAttribute("channel", new THREE.Float32BufferAttribute(channel, 2))
		const shader = new THREE.ShaderMaterial({
			uniforms,
			side: THREE.DoubleSide,
			polygonOffset: true,
			polygonOffsetFactor: 1,
			polygonOffsetUnits: 1,
			vertexShader: `
				attribute vec2 channel;
				varying vec2 world,flow;
				varying float fall;
				void main(){
					flow=channel;
					fall=max(0.,-position.y-.14);
					world=position.xz;
					gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
				}`,
			fragmentShader: `
				varying vec2 world,flow;
				varying float fall;
				uniform sampler2D waves;
				uniform float time;
				uniform vec3 surface,shallows,glint,foam;
				void main(){
					vec2 p=vec2(world.x-world.y,world.x+world.y);
					vec2 drift=vec2(flow.y-time*.32,flow.x*.48);
					vec2 q=flow.y<0.?p/7.+vec2(.01,-.023)*time:drift/5.;
					vec3 a=texture2D(waves,q).rgb-.5;
					vec3 b=texture2D(waves,p/4.+vec2(.03,.018)*time).rgb-.5;
					float bank=abs(flow.x)+.075*a.z;
					float wave=a.y+b.y*.45;
					vec3 pool=mix(surface,shallows,.19+.64*smoothstep(.35,1.,bank)+wave*.32);
					pool*=.87+.16*smoothstep(-.05,.05,a.z+.6*b.z)-.24*smoothstep(.91,1.,bank);
					pool=mix(pool,glint,.65*smoothstep(.25,.36,wave-.4*abs(a.x)));
					float spray=smoothstep(.03,.24,fall)*(.56+.36*a.y+.14*sin(flow.x*32.+a.z));
					pool=mix(pool,foam,max(spray,smoothstep(.68,.81,fall)));
					gl_FragColor=vec4(pool,1.);
					#include <colorspace_fragment>
				}`,
		})
		return new THREE.Mesh(geometry, shader)
	}
	return { lake, stream, build }
}
