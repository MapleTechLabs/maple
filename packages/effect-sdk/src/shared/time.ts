import { Clock, Context, Duration } from "effect"

// Synchronous host callbacks run outside an Effect fiber. Use the same live clock as Effect spans.
const liveClock = Context.get(Context.empty(), Clock.Clock)

export const nowMillis = (): number => liveClock.currentTimeMillisUnsafe()
export const nowNanos = (): bigint => liveClock.currentTimeNanosUnsafe()

// Duration scales whole milliseconds as bigint, preserving epoch precision, and rounds fractional durations.
export const millisToNanos = (millis: number): bigint => Duration.toNanosUnsafe(Duration.millis(millis))
