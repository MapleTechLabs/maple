import { sin } from "@maple/math"
import type { FactoryLink, BeltSpan } from "./factory-routing"
import * as THREE from "three"
import type { Scope } from "./kit"
import { Number as Num, String as Str } from "effect"

const SAMPLES = 512

const programKey = () => "factory-flow-v2"

/** Bake routes once. The GPU moves each instance; a frame only advances one
 * uniform, with no per-crate matrix uploads or curve sampling on the CPU. */
function routeTexture(curve: THREE.Curve<THREE.Vector3>) {
	const data = new Float32Array(Num.multiply(SAMPLES, 8))
	for (let i = 0; i < SAMPLES; i = Num.increment(i)) {
		const progress = Num.divideUnsafe(i, Num.decrement(SAMPLES))
		const position = curve.getPointAt(progress)
		const tangent = curve.getTangentAt(progress)
		data.set([position.x, position.y, position.z, 1], Num.multiply(i, 4))
		data.set([tangent.x, tangent.y, tangent.z, 1], Num.multiply(Num.sum(SAMPLES, i), 4))
	}
	const texture = new THREE.DataTexture(data, SAMPLES, 2, THREE.RGBAFormat, THREE.FloatType)
	texture.needsUpdate = true
	return texture
}

const declarations = /* glsl */ `
attribute float factoryPhase;
uniform sampler2D factoryRoute;
uniform float factoryDistance;
uniform float factoryLift;
uniform vec2 factoryLimits;
uniform float factoryLength;

vec3 factorySample(float progress, float row) {
	float index = clamp(progress, 0.0, 1.0) * ${Num.decrement(SAMPLES)}.0;
	float left = floor(index);
	vec3 a = texture2D(factoryRoute, vec2((left + 0.5) / ${SAMPLES}.0, row)).xyz;
	vec3 b = texture2D(factoryRoute, vec2((min(left + 1.0, ${Num.decrement(SAMPLES)}.0) + 0.5) / ${SAMPLES}.0, row)).xyz;
	return mix(a, b, fract(index));
}
`

const placement = /* glsl */ `
float factoryProgress = fract(factoryPhase + factoryDistance / factoryLength);
float travel = factoryProgress * factoryLength;
float factoryScale = smoothstep(factoryLimits.x, factoryLimits.x + .21, travel)
	* smoothstep(factoryLimits.y, factoryLimits.y + .21, factoryLength-travel);
vec3 factoryCenter = factorySample(factoryProgress, 0.25);
vec3 factoryDirection = normalize(factorySample(factoryProgress, 0.75));
// Pitch with the ramp, keeping the bases on the tread even while climbing.
vec3 across = normalize(cross(vec3(0.,1.,0.), factoryDirection));
vec3 up = cross(factoryDirection,across);
mat3 factoryRotation = mat3(across,up,factoryDirection);
factoryCenter += up * factoryLift * factoryScale;

`

export type MotionShader = Parameters<THREE.Material["onBeforeCompile"]>[0]

export interface FactoryMotion {
	readonly phases: Float32Array
	readonly material: {
		readonly onBeforeCompile: (shader: MotionShader) => void
		readonly customProgramCacheKey: () => string
	}
}

/** The route texture, the cargo phases and the shader patch. */
export function factoryMotion(
	scope: Scope,
	link: FactoryLink,
	count: number,
	distance: THREE.IUniform<number>,
	lift: number,
	span: BeltSpan,
	seed: number,
): FactoryMotion {
	const texture = routeTexture(link.curve)
	// Kept in the scope only so the build that made it can dispose it.
	scope.textures.set(`route:${scope.textures.size}:${link.id}`, texture)
	// Vary spacing a little within each slot without letting neighbours collide.
	const phases = Float32Array.from({ length: count }, (_, i) =>
		Num.divideUnsafe(
			Num.sum(
				Num.sum(i, Num.divideUnsafe(Num.remainder(seed, 97), 97)),
				Num.multiply(0.135, sin(Num.sum(Num.multiply(i, 3.79), seed))),
			),
			count,
		),
	)
	const length = link.curve.getLength()
	const margin = Num.ReducerMin.combine(0.23, Num.multiply(length, 0.24))
	const uniforms = {
		factoryRoute: { value: texture },
		factoryDistance: distance,
		factoryLift: { value: lift },
		factoryLength: { value: length },
		factoryLimits: { value: new THREE.Vector2(span.inlet ? 0 : margin, span.outlet ? 0 : margin) },
	}
	const onBeforeCompile = (shader: MotionShader) => {
		Object.assign(shader.uniforms, uniforms)
		shader.vertexShader = Str.replace(
			"#include <begin_vertex>",
			"#include <begin_vertex>\ntransformed = factoryCenter + factoryRotation * transformed * factoryScale;",
		)(
			Str.replace(
				"#include <beginnormal_vertex>",
				"#include <beginnormal_vertex>\nobjectNormal = factoryRotation * objectNormal;",
			)(
				Str.replace(
					"void main() {",
					`void main() {\n${placement}`,
				)(
					Str.replace(
						"#include <common>",
						`#include <common>\n${declarations}`,
					)(shader.vertexShader),
				),
			),
		)
	}
	return { phases, material: { onBeforeCompile, customProgramCacheKey: programKey } }
}
