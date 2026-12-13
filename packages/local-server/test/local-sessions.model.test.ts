import { ok } from "node:assert"
import { describe, expect, it } from "vitest"
import { DateTime, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import * as Commands from "@maple/oracle/commands"
import * as Gen from "@maple/oracle/gen"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { readDiscovery } from "../src/server-discovery"
import { serverDiscoveryPath, serverPidPath, storeOpenMarkerPath } from "../src/store-version"

// Several `alchemy dev` sessions of one stack, started and stopped in any order,
// against one store. Whatever the order, while any session runs exactly one of
// them owns the store, every session's Workers reach a live server on one stable
// endpoint, and once all have stopped the store is closed with no claim left.

const libchdbAvailable =
	(process.env.MAPLE_LIBCHDB !== undefined && existsSync(process.env.MAPLE_LIBCHDB)) ||
	existsSync(join(homedir(), ".maple", "bin", "libchdb.so")) ||
	existsSync(join(homedir(), ".maple", "bin", "libchdb.dylib"))
const skipWithoutChdb = process.env.MAPLE_REQUIRE_LIBCHDB !== "1" && !libchdbAvailable

const SESSION = join(import.meta.dir, "fixtures", "local-session.ts")

const decodeSessionLine = Schema.decodeUnknownSync(
	Schema.fromJsonString(
		Schema.Struct({
			endpoint: Schema.optionalKey(Schema.String),
			error: Schema.optionalKey(Schema.String),
		}),
	),
)

interface Session {
	readonly process: Bun.Subprocess<"ignore", "pipe", "pipe">
	readonly endpoint: string
	/** Everything the session logged, for the failure message. */
	readonly log: string[]
}

interface World {
	readonly root: string
	readonly dataDir: string
	readonly port: number
	readonly sessions: Session[]
}

const freePort = () => {
	const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } })
	const port = probe.port
	probe.stop(true)
	return port
}

/** The `SESSION ` line a fixture prints once started or refused. */
const readSession = async (child: Bun.Subprocess<"ignore", "pipe", "pipe">, log: string[], drain = true) => {
	const reader = child.stdout.getReader()
	const decoder = new TextDecoder()
	let buffered = ""
	const deadline = DateTime.nowUnsafe().epochMilliseconds + 20_000
	while (DateTime.nowUnsafe().epochMilliseconds < deadline) {
		const { value, done } = await reader.read()
		if (done) break
		const chunk = decoder.decode(value, { stream: true })
		buffered += chunk
		log.push(chunk)
		const found = Arr.findFirst(Str.split("\n")(buffered), (candidate) =>
			Str.startsWith("SESSION ")(candidate),
		)
		if (Option.isSome(found)) {
			const line = found.value
			reader.releaseLock()
			// Keep draining so the child never blocks on a full pipe.
			if (drain)
				void child.stdout.pipeTo(
					new WritableStream({ write: (bytes) => void log.push(decoder.decode(bytes)) }),
				)
			return decodeSessionLine(Str.slice("SESSION ".length)(line))
		}
	}
	throw new Error(`session printed no SESSION line: ${buffered}`)
}

const healthy = async (endpoint: string) => {
	try {
		// Generous: other work on the machine can stall a sidecar for seconds.
		const response = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(3000) })
		return response.ok
	} catch {
		return false
	}
}

/** The PID the claim file names, if any. */
const claimPid = (dataDir: string) => {
	const path = serverPidPath(dataDir)
	if (!existsSync(path)) return undefined
	const pid = Number.parseInt(readFileSync(path, "utf8"), 10)
	return Number.isInteger(pid) ? pid : undefined
}

/** The PID the discovery record names, if any. */
const discoveryPid = (dataDir: string) =>
	Option.getOrUndefined(
		Option.map(Effect.runSync(readDiscovery(serverDiscoveryPath(dataDir))), (found) => found.pid),
	)

interface Observed {
	readonly owner: number | undefined
	readonly discovered: number | undefined
	readonly open?: boolean
	readonly alive?: ReadonlyArray<number>
	readonly endpoints?: ReadonlyArray<string>
	readonly serving?: ReadonlyArray<boolean>
}

/** Poll until the invariants hold, or report how they last failed. */
const settled = async (world: World) => {
	const deadline = DateTime.nowUnsafe().epochMilliseconds + 30_000
	let last: Observed | undefined
	while (DateTime.nowUnsafe().epochMilliseconds < deadline) {
		const owner = claimPid(world.dataDir)
		const discovered = discoveryPid(world.dataDir)
		const alive = Arr.map(world.sessions, (session) => session.process.pid)
		const endpoints = [...new Set(Arr.map(world.sessions, (session) => session.endpoint))]
		if (alive.length === 0) {
			last = { owner, discovered, open: existsSync(storeOpenMarkerPath(world.dataDir)) }
			if (
				owner === undefined &&
				discovered === undefined &&
				!existsSync(storeOpenMarkerPath(world.dataDir))
			)
				return
		} else {
			const serving = await Promise.all(Arr.map(endpoints, healthy))
			last = { owner, discovered, alive, endpoints, serving }
			if (
				owner !== undefined &&
				alive.includes(owner) &&
				discovered === owner &&
				endpoints.length === 1 &&
				Arr.every(serving, Boolean)
			)
				return
		}
		await Bun.sleep(200)
	}
	const logs = Arr.map(
		world.sessions,
		(session) => `--- PID ${session.process.pid}\n${Arr.join(session.log, "")}`,
	)
	throw new Error(`sessions never settled: ${JSON.stringify(last)}\n${Arr.join(logs, "\n")}`)
}

const startSession = async (world: World) => {
	const child = Bun.spawn(["bun", SESSION, world.dataDir, String(world.port)], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	})
	const log: string[] = []
	void child.stderr.pipeTo(
		new WritableStream({ write: (bytes) => void log.push(new TextDecoder().decode(bytes)) }),
	)
	const printed = await readSession(child, log)
	expect(printed.error).toBeUndefined()
	world.sessions.push({ process: child, endpoint: printed.endpoint!, log })
}

const stopSession = async (world: World, pick: number) => {
	const [session] = world.sessions.splice(pick % world.sessions.length, 1)
	ok(session !== undefined)
	session.process.kill("SIGTERM")
	// A session that cannot close within the deadline is a failure, not a hung test.
	const exited = await Promise.race([session.process.exited, Bun.sleep(30_000).then(() => "timed out")])
	if (exited === "timed out") session.process.kill("SIGKILL")
	expect({ exited, log: exited === 0 ? "" : Arr.join(session.log, "") }).toEqual({
		exited: 0,
		log: "",
	})
}

type Command = { readonly _tag: "Start" } | { readonly _tag: "Stop"; readonly pick: number }
interface Model {
	readonly running: number
}

const command = Gen.oneOf(
	Gen.Constant<Command>({ _tag: "Start" }),
	Gen.map(Gen.int(0, 5), (pick): Command => ({ _tag: "Stop", pick })),
)

// After every command the sessions settle (one owner, one live endpoint), and the live count
// matches the model. The run ends by stopping whoever is left, so the store must end closed.
const sessions: Commands.Spec<Command, Model, World, void, number, never, never> = {
	id: "always have exactly one owner, one live endpoint, and a clean store at the end",
	command,
	minCommands: 1,
	maxCommands: 7,
	model: {
		initial: () => ({ running: 0 }),
		precondition: (model, cmd) => (cmd._tag === "Start" ? model.running < 3 : model.running > 0),
		next: (model, cmd) => ({ running: model.running + (cmd._tag === "Start" ? 1 : -1) }),
	},
	real: {
		setup: Effect.acquireRelease(
			Effect.sync(() => {
				const root = mkdtempSync(join(tmpdir(), "maple-local-sessions-"))
				return { root, dataDir: join(root, "data"), port: freePort(), sessions: Arr.empty<Session>() }
			}),
			(world) =>
				Effect.sync(() => {
					Arr.forEach(world.sessions, (session) => session.process.kill("SIGKILL"))
					rmSync(world.root, { recursive: true, force: true })
				}),
		),
		run: (world, cmd) =>
			Effect.promise(() => (cmd._tag === "Start" ? startSession(world) : stopSession(world, cmd.pick))),
		observe: (world) =>
			Effect.promise(async () => {
				await settled(world)
				return world.sessions.length
			}),
		finish: (world) =>
			Effect.forEach(
				[...world.sessions],
				() =>
					Effect.promise(async () => {
						await stopSession(world, 0)
						await settled(world)
					}),
				{ discard: true },
			),
	},
	check: (model, _reply, running) => running === model.running,
}

describe.skipIf(skipWithoutChdb)("several alchemy dev sessions on one store", () => {
	it.each(["foreign-exit", "lost-stdout"])(
		"reopens cleanly after %s",
		async (mode) => {
			const root = mkdtempSync(join(tmpdir(), "maple-local-exit-"))
			const dataDir = join(root, "data")
			const children: Bun.Subprocess<"ignore", "pipe", "pipe">[] = []
			const log: string[] = []
			const spawn = (exitMode: string) => {
				const child = Bun.spawn(["bun", SESSION, dataDir, "0", exitMode], {
					stdin: "ignore",
					stdout: "pipe",
					stderr: "pipe",
				})
				children.push(child)
				void child.stderr.pipeTo(
					new WritableStream({ write: (bytes) => void log.push(new TextDecoder().decode(bytes)) }),
				)
				return child
			}
			try {
				const child = spawn(mode)
				const started = await readSession(child, [], false)
				expect(started.error).toBeUndefined()
				const ingested = await fetch(`${started.endpoint}/v1/logs`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						resourceLogs: [
							{
								scopeLogs: [
									{
										logRecords: [
											{
												timeUnixNano: String(
													BigInt(DateTime.nowUnsafe().epochMilliseconds) *
														1_000_000n,
												),
												body: { stringValue: "survives-exit" },
											},
										],
									},
								],
							},
						],
					}),
				})
				expect(ingested.status).toBe(200)
				const readLog = async (endpoint: string) => {
					const response = await fetch(`${endpoint}/local/query`, {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							sql: "SELECT Body FROM logs WHERE OrgId = 'local' AND Body = 'survives-exit'",
						}),
					})
					expect(response.status).toBe(200)
					return response.json()
				}
				// A query flushes the ingest batch before the host exits.
				expect(await readLog(started.endpoint!)).toEqual([{ Body: "survives-exit" }])
				if (mode === "lost-stdout") {
					await child.stdout.cancel()
					child.kill("SIGUSR2")
				} else child.kill("SIGTERM")
				const exited = await Promise.race([child.exited, Bun.sleep(10_000).then(() => "timeout")])
				expect(existsSync(storeOpenMarkerPath(dataDir)), Arr.join(log, "")).toBe(false)
				if (mode === "foreign-exit") expect(exited, Arr.join(log, "")).toBe(143)
				// Bun versions differ on whether EPIPE is an unhandled error or a native exit.
				else expect([0, 1], Arr.join(log, "")).toContain(exited)
				const reopened = spawn("scoped")
				const printed = await readSession(reopened, [])
				expect(printed.error).toBeUndefined()
				expect(await healthy(printed.endpoint!)).toBe(true)
				expect(await readLog(printed.endpoint!)).toEqual([{ Body: "survives-exit" }])
				reopened.kill("SIGTERM")
				expect(await reopened.exited).toBe(0)
			} finally {
				for (const child of children) if (child.exitCode === null) child.kill("SIGKILL")
				await Promise.all(Arr.map(children, (child) => child.exited))
				rmSync(root, { recursive: true, force: true })
			}
		},
		60_000,
	)

	it("refuses a dirty takeover once without retrying", async () => {
		const root = mkdtempSync(join(tmpdir(), "maple-local-dirty-takeover-"))
		const dataDir = join(root, "data")
		const children: Bun.Subprocess<"ignore", "pipe", "pipe">[] = []
		const port = freePort()
		const spawn = () => {
			const child = Bun.spawn(["bun", SESSION, dataDir, String(port)], {
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			})
			children.push(child)
			return child
		}
		try {
			const owner = spawn()
			void owner.stderr.pipeTo(new WritableStream({ write() {} }))
			expect((await readSession(owner, [])).error).toBeUndefined()
			const sharer = spawn()
			const log: string[] = []
			void sharer.stderr.pipeTo(
				new WritableStream({ write: (bytes) => void log.push(new TextDecoder().decode(bytes)) }),
			)
			expect((await readSession(sharer, log)).error).toBeUndefined()
			owner.kill("SIGKILL")
			await owner.exited
			expect(existsSync(storeOpenMarkerPath(dataDir))).toBe(true)
			// The retry clock lives in a separate Bun process; fake timers cannot drive it.
			const deadline = DateTime.nowUnsafe().epochMilliseconds + 10_000
			while (
				!Str.includes("not cleanly closed")(Arr.join(log, "")) &&
				DateTime.nowUnsafe().epochMilliseconds < deadline
			)
				await Bun.sleep(50)
			expect(Arr.join(log, "")).toContain("not cleanly closed")
			await Bun.sleep(3500)
			const output = Arr.join(log, "")
			expect(Arr.fromIterable(Str.matchAll(/cannot take over Maple Local/g)(output))).toHaveLength(1)
			expect(output).toContain('onDirtyStore: "wipe"')
			expect(output).not.toContain("; retrying")
		} finally {
			for (const child of children) if (child.exitCode === null) child.kill("SIGKILL")
			await Promise.all(Arr.map(children, (child) => child.exited))
			rmSync(root, { recursive: true, force: true })
		}
	}, 60_000)

	Commands.test(it, sessions, { runs: 25, maxShrinks: 20, timeout: 900_000 })
})
