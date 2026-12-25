import { Effect, HashSet, Ref } from "effect"

// Module scope is the isolate: Workers rebuild their layers for every event, not this.
const logged = Ref.makeUnsafe(HashSet.empty<string>())

/** Runs `log` the first time an isolate reaches `key`, for a line that describes the deployment. */
export const logOncePerIsolate = (key: string, log: Effect.Effect<void>): Effect.Effect<void> =>
	Ref.modify(logged, (keys): readonly [boolean, HashSet.HashSet<string>] => [
		!HashSet.has(keys, key),
		HashSet.add(keys, key),
	]).pipe(Effect.flatMap((first) => (first ? log : Effect.void)))
