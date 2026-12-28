import { createServer, type Socket } from "node:net"
import { expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { withAdminExecutor } from "./ingest-role-membership.ts"

/** AuthenticationOk, then ReadyForQuery: all a client needs to count as connected. */
const ACCEPT = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0, 0x5a, 0, 0, 0, 5, 0x49])

const refusal = Buffer.from("SFATAL\0VFATAL\0C28P01\0Mpassword authentication failed\0\0", "latin1")
const REFUSE = Buffer.concat([Buffer.from([0x45, 0, 0, 0, refusal.length + 4]), refusal])

/** A Postgres stand-in: `answer` gets each connection's socket after its startup message. */
const fakePostgres = (answer: (attempt: number, socket: Socket) => void) =>
	Effect.gen(function* () {
		const seen = { attempts: 0 }
		const server = createServer((socket) => {
			socket.on("error", () => {})
			socket.once("data", () => {
				seen.attempts += 1
				answer(seen.attempts, socket)
			})
		})
		yield* Effect.acquireRelease(
			Effect.callback<void>((resume) => {
				server.listen(0, "127.0.0.1", () => resume(Effect.void))
			}),
			() => Effect.sync(() => server.close()),
		)
		const address = server.address()
		const port = typeof address === "object" && address !== null ? address.port : 0
		return { seen, config: { connectionString: `postgresql://admin:pw@127.0.0.1:${port}/postgres` } }
	})

it.live("connects again when the server drops the connection", () =>
	Effect.gen(function* () {
		const { seen, config } = yield* fakePostgres((attempt, socket) =>
			attempt < 3 ? socket.destroy() : socket.write(ACCEPT),
		)
		let uses = 0
		yield* withAdminExecutor(config, () => Effect.sync(() => (uses += 1)), "1 millis")
		expect(seen.attempts).toBe(3)
		expect(uses).toBe(1)
	}),
)

it.live("gives up when every connection drops", () =>
	Effect.gen(function* () {
		const { seen, config } = yield* fakePostgres((_attempt, socket) => socket.destroy())
		const error = yield* Effect.flip(withAdminExecutor(config, () => Effect.void, "1 millis"))
		expect(error.message).toContain("Connection terminated unexpectedly")
		expect(seen.attempts).toBe(4)
	}),
)

it.live("does not retry a login the server refused", () =>
	Effect.gen(function* () {
		const { seen, config } = yield* fakePostgres((_attempt, socket) => socket.end(REFUSE))
		const error = yield* Effect.flip(withAdminExecutor(config, () => Effect.void, "1 millis"))
		expect(error.message).toContain("password authentication failed")
		expect(seen.attempts).toBe(1)
	}),
)
