import * as Num from "effect/Number"
import { imul } from "@maple/math"
import { createServer } from "node:net"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { codeUnitAt } from "@maple/strings"

const RANGE_SIZE = 10000
const PROBE_WIDTH = 16

/** Probed routes and plan-time Worker ports live in disjoint ranges so a hash collision cannot pair them. */
export const PortRange = { route: 40000, worker: 50000 } as const

const fnv1a = (input: string): number => {
	let hash = 0x811c9dc5
	for (let i = 0; i < input.length; i = Num.increment(i)) {
		hash ^= codeUnitAt(input, i)
		hash = imul(hash, 0x01000193) >>> 0
	}
	return hash
}

/** The port `key` maps to before probing; stable across machines. */
export const preferredPort = (key: string, base: number = PortRange.route): number =>
	Num.sum(base, Num.remainder(fnv1a(key), RANGE_SIZE))

/** Bind-probe `port` on loopback (`0` = any free one); resolves the bound port. */
const tryListen = (port: number): Effect.Effect<number | undefined> =>
	Effect.callback<number | undefined>((resume) => {
		const server = createServer()
		server.unref()
		server.on("error", () => resume(Effect.undefined))
		server.listen({ host: "127.0.0.1", port }, () => {
			const address = server.address()
			const bound = address !== null && typeof address !== "string" ? address.port : undefined
			server.close(() => resume(Effect.succeed(bound)))
		})
		return Effect.sync(() => {
			server.close()
		})
	})

export class NoFreePortError extends Schema.TaggedError<NoFreePortError>()("Portless.NoFreePortError", {
	key: Schema.String,
	message: Schema.String,
}) {}

/** A free port for `key`: the preferred one, then a few steps forward, then any. */
export const choosePort = (key: string): Effect.Effect<number, NoFreePortError> =>
	Effect.gen(function* () {
		const preferred = preferredPort(key)
		const probe = (offset: number): Effect.Effect<number | undefined> =>
			offset >= PROBE_WIDTH
				? Effect.undefined
				: tryListen(Num.sum(preferred, offset)).pipe(
						Effect.filterOrElse(
							(bound) => bound !== undefined,
							() => probe(Num.increment(offset)),
						),
					)
		const bound = yield* probe(0)
		if (bound !== undefined) return bound
		const random = yield* tryListen(0)
		if (random === undefined) {
			return yield* new NoFreePortError({ key, message: `could not find a free port for ${key}` })
		}
		return random
	})
