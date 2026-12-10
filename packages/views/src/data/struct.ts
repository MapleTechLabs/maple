import { Struct } from "effect"

type EvolveTransform<O> = Partial<{ [K in keyof O]: (a: O[K]) => O[K] }>

type StrictKeys<O, T> =
	T extends Record<string, unknown>
		? Exclude<keyof T, keyof O> extends never
			? T
			: T & { [K in `Invalid key: ${Exclude<keyof T, keyof O> & string}`]: never }
		: never

type Evolved<O, T> = {
	[K in keyof O]: K extends keyof T ? (T[K] extends (a: never) => infer R ? R : O[K]) : O[K]
}

/**
 * A copy of `obj` with the named fields passed through their functions; a key `obj` lacks is a
 * type error. `Struct.evolve` with the stricter keys Foldkit's `modifyFields` had.
 */
export const modifyFields: {
	<O, const T extends EvolveTransform<O>>(t: StrictKeys<O, T>): (obj: O) => Evolved<O, T>
	<O, const T extends EvolveTransform<O>>(obj: O, t: StrictKeys<O, T>): Evolved<O, T>
} = Struct.evolve
