// BOUNDARY-FILE: Generic shallow key-case conversion between camelCase internal DTOs and snake_case v2 wire contracts.
import { Array as Arr, String as Str } from "effect"

type CamelToSnake<S extends string> = S extends `${infer Head}${infer Tail}`
	? Tail extends Uncapitalize<Tail>
		? `${Lowercase<Head>}${CamelToSnake<Tail>}`
		: `${Lowercase<Head>}_${CamelToSnake<Tail>}`
	: S

type SnakeToCamel<S extends string> = S extends `${infer Head}_${infer Tail}`
	? `${Head}${Capitalize<SnakeToCamel<Tail>>}`
	: S

type RequiredDefinedKeys<T extends object> = {
	[K in keyof T]-?: Record<never, never> extends Pick<T, K>
		? never
		: undefined extends T[K]
			? never
			: K
}[keyof T]

type OptionalDefinedKeys<T extends object> = Exclude<keyof T, RequiredDefinedKeys<T>>

export type SnakeKeyed<T extends object> = T extends object
	? {
			[K in RequiredDefinedKeys<T> as K extends string ? CamelToSnake<K> : K]: T[K]
		} & {
			[K in OptionalDefinedKeys<T> as K extends string ? CamelToSnake<K> : K]?: Exclude<
				T[K],
				undefined
			>
		}
	: never

export type CamelKeyed<T extends object> = T extends object
	? {
			[K in RequiredDefinedKeys<T> as K extends string ? SnakeToCamel<K> : K]: T[K]
		} & {
			[K in OptionalDefinedKeys<T> as K extends string ? SnakeToCamel<K> : K]?: Exclude<
				T[K],
				undefined
			>
		}
	: never

const camelToSnakeKey = (key: string): string =>
	Str.toLowerCase(Str.replace(/(?!^)([A-Z])/g, "_$1")(key))

const snakeToCamelKey = (key: string): string =>
	Arr.join(
		Arr.map(Str.split("_")(key), (segment, index) => (index === 0 ? segment : Str.capitalize(segment))),
		"",
	)

/**
 * Shallowly converts own defined keys of a camelCase DTO into snake_case wire keys,
 * preserving exact optionality (`undefined` values are omitted).
 */
export const toSnakeKeys = <T extends object>(source: T): SnakeKeyed<T> => {
	const result: Record<string, unknown> = {}
	// oxlint-disable-next-line effecttsgo/prefer-effect-record -- T is an arbitrary DTO interface without an index signature
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) result[camelToSnakeKey(key)] = value
	}
	// SAFETY: Each own defined camelCase key is mapped 1:1 to its CamelToSnake key with the same value.
	return result as SnakeKeyed<T>
}

/**
 * Shallowly converts own defined keys of a snake_case v2 payload into camelCase DTO keys,
 * omitting `undefined` optional properties for `exactOptionalPropertyTypes`.
 */
export const toCamelKeys = <T extends object>(source: T): CamelKeyed<T> => {
	const result: Record<string, unknown> = {}
	// oxlint-disable-next-line effecttsgo/prefer-effect-record -- T is an arbitrary DTO interface without an index signature
	for (const [key, value] of Object.entries(source)) {
		if (value !== undefined) result[snakeToCamelKey(key)] = value
	}
	// SAFETY: Each own defined snake_case key is mapped 1:1 to its SnakeToCamel key with the same value.
	return result as CamelKeyed<T>
}
