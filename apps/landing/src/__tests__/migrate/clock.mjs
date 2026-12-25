/**
 * Moves the clock by a number of milliseconds and lets it go on ticking. The tests import it, and their
 * runner processes load it before `run.mjs`, so both agree on what day it is.
 */
const RealDate = Date
let shift = 0

class ShiftedDate extends RealDate {
	constructor(...parts) {
		if (parts.length === 0) super(RealDate.now() + shift)
		else super(...parts)
	}
	static now() {
		return RealDate.now() + shift
	}
}

/** The clock shows this time from now on. */
export const setClock = (time) => {
	shift = time - RealDate.now()
	globalThis.Date = ShiftedDate
}
export const clockShift = () => shift

// Waits that much shorter, for tests of long outages.
const speed = Number(process.env.CLOCK_SPEED ?? 1)
if (speed !== 1) {
	const { setTimeout } = globalThis
	globalThis.setTimeout = (run, ms, ...rest) => setTimeout(run, ms / speed, ...rest)
}
if (process.env.CLOCK_SHIFT_MS) setClock(RealDate.now() + Number(process.env.CLOCK_SHIFT_MS))
