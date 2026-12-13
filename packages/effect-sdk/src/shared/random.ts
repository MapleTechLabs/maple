import { Context, Number as Num, Random } from "effect"

const liveRandom = Context.get(Context.empty(), Random.Random)

export const randomDouble = (): number => liveRandom.nextDoubleUnsafe()

export const generateId = (length: number): string => {
	const chars = "0123456789abcdef"
	let result = ""
	for (let i = 0; i < length; i = Num.increment(i)) {
		// Each draw is in [0, 1), so truncating yields exactly one hex digit.
		result += chars[Num.multiply(randomDouble(), chars.length) >>> 0]
	}
	return result
}
