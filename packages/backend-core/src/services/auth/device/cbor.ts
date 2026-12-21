import { Number as Num, Array as Arr, Option } from "effect"
/**
 * A bounded CBOR (RFC 8949) decoder for App Attest attestation objects: definite-length
 * integers, byte and text strings, arrays, maps and simple values. Anything else, or anything
 * past the depth and size limits, decodes to `undefined` rather than throwing.
 */

export type CborValue =
	| number
	| string
	| boolean
	| null
	| Uint8Array
	| ReadonlyArray<CborValue>
	| ReadonlyMap<CborValue, CborValue>

interface Decoded {
	readonly value: CborValue
	readonly next: number
}

const MAX_DEPTH = 8
const MAX_ITEMS = 64

const readHead = (
	bytes: Uint8Array,
	offset: number,
): { major: number; argument: number; next: number } | undefined => {
	const initial = bytes[offset]
	if (initial === undefined) return undefined
	const major = initial >> 5
	const info = initial & 0x1f
	if (info < 24) return { major, argument: info, next: Num.increment(offset) }
	const width = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : 0
	if (width === 0 || Num.sum(Num.increment(offset), width) > bytes.length) return undefined
	const argument = bytes
		.subarray(Num.increment(offset), Num.sum(Num.increment(offset), width))
		.reduce((acc, byte) => Num.sum(Num.multiply(acc, 256), byte), 0)
	return Number.isSafeInteger(argument)
		? { major, argument, next: Num.sum(Num.increment(offset), width) }
		: undefined
}

const decodeMany = (
	bytes: Uint8Array,
	offset: number,
	remaining: number,
	depth: number,
	acc: ReadonlyArray<CborValue>,
): { readonly values: ReadonlyArray<CborValue>; readonly next: number } | undefined => {
	if (remaining === 0) return { values: acc, next: offset }
	const item = decodeItem(bytes, offset, depth)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(item), (item) =>
			decodeMany(bytes, item.next, Num.decrement(remaining), depth, [...acc, item.value]),
		),
	)
}

const decodeItem = (bytes: Uint8Array, offset: number, depth: number): Decoded | undefined => {
	const head = readHead(bytes, offset)
	if (head === undefined || depth > MAX_DEPTH) return undefined
	const { major, argument, next } = head
	switch (major) {
		case 0:
			return { value: argument, next }
		case 1:
			return { value: Num.subtract(-1, argument), next }
		case 2:
		case 3: {
			const end = Num.sum(next, argument)
			if (end > bytes.length) return undefined
			const slice = bytes.slice(next, end)
			return { value: major === 2 ? slice : new TextDecoder().decode(slice), next: end }
		}
		case 4: {
			if (argument > MAX_ITEMS) return undefined
			const items = decodeMany(bytes, next, argument, Num.increment(depth), [])
			return Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(items), (items) => ({
					value: items.values,
					next: items.next,
				})),
			)
		}
		case 5: {
			if (argument > MAX_ITEMS) return undefined
			const items = decodeMany(bytes, next, Num.multiply(argument, 2), Num.increment(depth), [])
			if (items === undefined) return undefined
			const pairs = Array.from(
				{ length: argument },
				(_, index) =>
					[
						items.values[Num.multiply(index, 2)],
						items.values[Num.increment(Num.multiply(index, 2))],
					] as const,
			)
			return {
				value: new Map(
					Arr.filter(
						pairs,
						(pair): pair is readonly [CborValue, CborValue] =>
							pair[0] !== undefined && pair[1] !== undefined,
					),
				),
				next: items.next,
			}
		}
		case 7:
			return argument === 20
				? { value: false, next }
				: argument === 21
					? { value: true, next }
					: argument === 22
						? { value: null, next }
						: undefined
		default:
			return undefined
	}
}

/** Decode exactly one item spanning all of `bytes`. */
export const decodeCbor = (bytes: Uint8Array): CborValue | undefined => {
	const item = decodeItem(bytes, 0, 0)
	return item !== undefined && item.next === bytes.length ? item.value : undefined
}

export const isCborMap = (value: CborValue | undefined): value is ReadonlyMap<CborValue, CborValue> =>
	value instanceof Map

export const isCborBytes = (value: CborValue | undefined): value is Uint8Array => value instanceof Uint8Array
