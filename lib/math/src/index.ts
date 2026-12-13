// Platform primitives missing from effect/Number. Keep the native IEEE-754
// implementations for geometry, transcendental functions and integer hashing.
export const {
	PI,
	SQRT1_2,
	SQRT2,
	abs,
	ceil,
	floor,
	trunc,
	acos,
	acosh,
	asin,
	asinh,
	atan,
	atan2,
	atanh,
	cos,
	cosh,
	sin,
	sinh,
	tan,
	tanh,
	cbrt,
	exp,
	hypot,
	imul,
	log,
	log10,
	log2,
	pow,
	sqrt,
	// Unlike Number.sign (an Ordering), this preserves NaN and negative zero.
	sign,
} = Math

// IEEE-754 division returns signed infinity or NaN at zero. Effect's divide
// returns None there, and divideUnsafe throws. The distinction matters in PromQL.
export const floatingDivide = (value: number, divisor: number): number => value / divisor

// PromQL's % uses binary floating-point remainder. Effect's decimal
// remainder would change e.g. 0.3 % 0.1 and finite inputs modulo infinity.
export const floatingRemainder = (value: number, divisor: number): number => value % divisor
