import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { basename, dirname, join, resolve } from "node:path"
import {
	Array as Arr,
	Config,
	ConfigProvider,
	Deferred,
	Duration,
	Effect,
	Fiber,
	Option,
	Schedule,
	Schema,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import type { Logger, Plugin, ViteDevServer } from "vite"

export interface MapleLocalOptions {
	/**
	 * `"persistent"` (default) keeps telemetry in `dataDir` between dev server runs. `"memory"`
	 * keeps it for one run only (`maple start --in-memory`).
	 */
	readonly mode?: "persistent" | "memory"
	/** The store for `"persistent"` mode, relative to the Vite root. Defaults to `.maple/local/data`. */
	readonly dataDir?: string
	/** The server's port. Defaults to a port derived from the project, or any free one if it is taken. */
	readonly port?: number
	/** The Maple CLI to run. Defaults to `MAPLE_BIN`, then `maple` on PATH. */
	readonly command?: string
	/**
	 * Set `MAPLE_ENDPOINT` and `OTEL_EXPORTER_OTLP_ENDPOINT` in the dev server's process, so server
	 * code Vite runs (SSR, API routes) reports to this server too. On by default.
	 */
	readonly serverEnv?: boolean
}

/** Why the local server did not come up, with the end of its log when it ran at all. */
export class MapleLocalStartError extends Schema.TaggedError<MapleLocalStartError>()(
	"@maple-dev/vite/MapleLocalStartError",
	{ message: Schema.String },
) {}

const INSTALL_HINT =
	"Install the Maple CLI with `brew install Makisuo/tap/maple` or `curl -fsSL https://maple.dev/cli/install | sh`, or point MAPLE_BIN at it."
/** The first start may download libchdb and migrate the store. */
const READY_TIMEOUT = Duration.minutes(2)
/** A Vite restart opens the new dev server before the old one closes; this covers any gap. */
const RELEASE_GRACE = Duration.seconds(2)
const LOG_TAIL_LINES = 20

const LocalStatus = Schema.Struct({
	service: Schema.Literal("maple-local"),
	pid: Schema.Number,
	dataDir: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const Discovery = Schema.Struct({ pid: Schema.Number, url: Schema.String, dataDir: Schema.String })
const decodeDiscovery = Schema.decodeUnknownOption(Schema.fromJsonString(Discovery))
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.String))

const startError = (message: string) => new MapleLocalStartError({ message })

/** Mirrors `dataDirSidecarPath` in `@maple/local-server`: files that sit beside a data dir. */
export const sidecarPath = (dataDir: string, name: string): string => {
	const resolved = resolve(dataDir)
	const base = basename(resolved)
	return join(dirname(resolved), base === "data" ? name : `${base}.${name}`)
}

/** A port in 41000-41999 picked from the project path, so the UI keeps its address between runs. */
export const preferredPort = (key: string): number => {
	const hash = Arr.reduce(Arr.fromIterable(Buffer.from(key, "utf8")), 0x811c9dc5, (h, byte) =>
		Math.imul(h ^ byte, 0x01000193),
	)
	return 41_000 + ((hash >>> 0) % 1_000)
}

const listenOn = (port: number) =>
	Effect.callback<number, MapleLocalStartError>((resume) => {
		const probe = createServer()
		probe.once("error", (cause) =>
			resume(Effect.fail(startError(`port ${port} is taken: ${cause.message}`))),
		)
		probe.listen(port, "127.0.0.1", () => {
			const address = probe.address()
			const bound = typeof address === "object" && address !== null ? address.port : port
			probe.close(() => resume(Effect.succeed(bound)))
		})
	})

const choosePort = (options: MapleLocalOptions, key: string) =>
	options.port !== undefined
		? listenOn(options.port)
		: listenOn(preferredPort(key)).pipe(Effect.catch(() => listenOn(0)))

const fetchStatus = (url: string) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const response = yield* client.get(`${url}/local/status`)
		if (response.status !== 200) return Option.none()
		const body = yield* response.json
		const status = yield* Schema.decodeUnknownEffect(LocalStatus)(body)
		return Option.some(status)
	}).pipe(
		Effect.timeout(Duration.seconds(2)),
		Effect.orElseSucceed(() => Option.none<typeof LocalStatus.Type>()),
	)

const readText = (path: string) =>
	Effect.try({
		try: () => readFileSync(path, "utf8"),
		catch: (cause) => startError(`could not read ${path}: ${String(cause)}`),
	})

/** A server another process started for the same store, found through its discovery file. */
const findRunning = (dataDir: string) =>
	Effect.gen(function* () {
		const path = sidecarPath(dataDir, "maple-server.json")
		if (!existsSync(path)) return Option.none<string>()
		const text = yield* readText(path)
		const discovery = decodeDiscovery(text)
		if (Option.isNone(discovery)) return Option.none<string>()
		const url = Str.replace(/\/+$/, "")(discovery.value.url)
		const status = yield* fetchStatus(url)
		const sameStore = Option.exists(
			status,
			(s) =>
				s.pid === discovery.value.pid && s.dataDir != null && resolve(s.dataDir) === resolve(dataDir),
		)
		return sameStore ? Option.some(url) : Option.none<string>()
	}).pipe(Effect.orElseSucceed(() => Option.none<string>()))

interface Running {
	readonly url: string
	/** Undefined for a server this process found already running: it is not ours to stop. */
	readonly child: ChildProcess | undefined
	/** Settles once the server answers, or with why it never will. */
	readonly ready: Deferred.Deferred<void, MapleLocalStartError>
	refs: number
	pendingStop: Fiber.Fiber<void> | undefined
}

// Shared across plugin instances: a Vite restart reloads the config and makes a new plugin, but this
// module stays loaded from node_modules.
const registry = new Map<string, Running>()

let exitHookInstalled = false
const stopOnExit = () => {
	if (exitHookInstalled) return
	exitHookInstalled = true
	// SIGTERM lets the server checkpoint and close its store; it carries on after this process exits.
	process.once("exit", () =>
		Arr.forEach(Arr.fromIterable(registry.values()), (r) => r.child?.kill("SIGTERM")),
	)
}

const logTail = (logPath: string, fromByte: number) =>
	Effect.try({
		try: () => readFileSync(logPath).subarray(fromByte).toString("utf8"),
		catch: (cause) => startError(String(cause)),
	}).pipe(
		Effect.map((text) =>
			Arr.takeRight(
				Arr.filter(Str.split(text, "\n"), (line) => Str.trim(line) !== ""),
				LOG_TAIL_LINES,
			),
		),
		Effect.orElseSucceed((): Array<string> => []),
	)

type ChildEnd =
	| { readonly _tag: "spawnError"; readonly error: Error }
	| { readonly _tag: "exit"; readonly code: number | null; readonly signal: NodeJS.Signals | null }

/** Listens right away: a missing binary reports on the next tick, before any fiber runs. */
const watchEnd = (child: ChildProcess) => {
	const end = Deferred.makeUnsafe<ChildEnd>()
	child.once("error", (error) => Deferred.doneUnsafe(end, Effect.succeed({ _tag: "spawnError", error })))
	child.once("exit", (code, signal) =>
		Deferred.doneUnsafe(end, Effect.succeed({ _tag: "exit", code, signal })),
	)
	return end
}

const endMessage = (end: ChildEnd, logPath: string, fromByte: number, command: string) =>
	end._tag === "spawnError"
		? Effect.succeed(
				"code" in end.error && end.error.code === "ENOENT"
					? `could not find \`${command}\`. ${INSTALL_HINT}`
					: `could not run \`${command}\`: ${end.error.message}`,
			)
		: logTail(logPath, fromByte).pipe(
				Effect.map((tail) =>
					Arr.join(
						[
							`\`${command} start\` exited (${end.signal ?? `code ${end.code}`}) before it was ready:`,
							...tail,
						],
						"\n",
					),
				),
			)

const exited = (end: Deferred.Deferred<ChildEnd>, logPath: string, fromByte: number, command: string) =>
	Deferred.await(end).pipe(
		Effect.flatMap((result) => endMessage(result, logPath, fromByte, command)),
		Effect.flatMap((message) => Effect.fail(startError(message))),
	)

const waitReady = (url: string, child: ChildProcess) =>
	fetchStatus(url).pipe(
		Effect.flatMap((status) =>
			Option.exists(status, (s) => s.pid === child.pid)
				? Effect.void
				: Effect.fail(startError("not ready")),
		),
		Effect.retry(Schedule.spaced(Duration.millis(250))),
		Effect.timeoutOrElse({
			duration: READY_TIMEOUT,
			orElse: () =>
				Effect.fail(
					startError(
						`the Maple server on ${url} did not answer within ${Duration.format(READY_TIMEOUT)}`,
					),
				),
		}),
	)

const openLog = (logPath: string) =>
	Effect.try({
		try: () => {
			mkdirSync(dirname(logPath), { recursive: true })
			return { fromByte: existsSync(logPath) ? statSync(logPath).size : 0, fd: openSync(logPath, "a") }
		},
		catch: (cause) => startError(`could not open ${logPath}: ${String(cause)}`),
	})

/** The dev server's environment, without the update check a child has no terminal to show. */
const childEnv = (): NodeJS.ProcessEnv => ({
	// @effect-diagnostics-next-line processEnv:off -- the child inherits the dev server's environment
	...process.env,
	MAPLE_NO_UPDATE_CHECK: "1",
})

const startServer = (options: MapleLocalOptions, root: string, key: string) =>
	Effect.gen(function* () {
		const memory = options.mode === "memory"
		const dataDir = resolve(root, options.dataDir ?? ".maple/local/data")
		const fromEnv = yield* Config.option(Config.String("MAPLE_BIN")).pipe(
			Effect.orElseSucceed(() => Option.none<string>()),
		)
		const command = options.command ?? Option.getOrElse(fromEnv, () => "maple")
		const port = yield* choosePort(options, key)
		const url = `http://127.0.0.1:${port}`
		const logPath = memory
			? join(root, ".maple/local/maple-memory.log")
			: sidecarPath(dataDir, "maple.log")
		const log = yield* openLog(logPath)
		const store = memory ? ["--in-memory"] : ["--data-dir", dataDir]
		// The log file, not a pipe: the server outlives this process while it shuts down.
		const child = spawn(command, ["start", "--port", String(port), ...store, "--offline"], {
			cwd: root,
			stdio: ["ignore", log.fd, log.fd],
			env: childEnv(),
		})
		const end = watchEnd(child)
		closeSync(log.fd)
		stopOnExit()
		const ready = yield* Deferred.make<void, MapleLocalStartError>()
		yield* Effect.raceFirst(waitReady(url, child), exited(end, logPath, log.fromByte, command)).pipe(
			Effect.exit,
			Effect.flatMap((exit) => Deferred.done(ready, exit)),
			Effect.forkDetach,
		)
		return { url, child, ready, refs: 0, pendingStop: undefined } satisfies Running
	})

const adopt = (url: string) =>
	Effect.gen(function* () {
		const ready = yield* Deferred.make<void, MapleLocalStartError>()
		yield* Deferred.succeed(ready, undefined)
		return { url, child: undefined, ready, refs: 0, pendingStop: undefined } satisfies Running
	})

const acquire = (options: MapleLocalOptions, root: string) =>
	Effect.gen(function* () {
		const memory = options.mode === "memory"
		const dataDir = resolve(root, options.dataDir ?? ".maple/local/data")
		const key = memory ? `memory:${root}` : dataDir
		const existing = registry.get(key)
		if (existing !== undefined && existing.child?.exitCode == null) {
			if (existing.pendingStop !== undefined) yield* Fiber.interrupt(existing.pendingStop)
			existing.pendingStop = undefined
			existing.refs += 1
			return { key, running: existing }
		}
		const adopted = memory ? Option.none<string>() : yield* findRunning(dataDir)
		const running: Running = Option.isSome(adopted)
			? yield* adopt(adopted.value)
			: yield* startServer(options, root, key)
		running.refs += 1
		registry.set(key, running)
		return { key, running }
	})

const release = (key: string) =>
	Effect.gen(function* () {
		const running = registry.get(key)
		if (running === undefined) return
		running.refs -= 1
		if (running.refs > 0) return
		running.pendingStop = yield* Effect.sleep(RELEASE_GRACE).pipe(
			Effect.andThen(
				Effect.sync(() => {
					if (running.refs > 0) return
					registry.delete(key)
					running.child?.kill("SIGTERM")
				}),
			),
			Effect.forkDetach,
		)
	})

/** Runs one of this module's programs from a plugin hook, with the environment as it is now. */
const runHook = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
	Effect.runPromise(
		effect.pipe(
			Effect.provide([
				FetchHttpClient.layer,
				// @effect-diagnostics-next-line processEnv:off -- the plugin entry point snapshots the env per hook
				ConfigProvider.layer(ConfigProvider.fromEnvRecord({ ...process.env })),
			]),
		),
	)

const ansi = (open: number, close: number) => (text: string) =>
	process.stdout.isTTY === true ? `\u001b[${open}m${text}\u001b[${close}m` : text

/** Matches Vite's own `➜  Local:` lines. */
const printUrl = (logger: Logger, url: string) =>
	logger.info(`  ${ansi(32, 39)("➜")}  ${ansi(1, 22)("Maple")}:   ${ansi(36, 39)(`${url}/`)}`)

/**
 * Runs a Maple local server beside `vite dev`: one per project, with its own store under
 * `.maple/local` and its own port, stopped when the dev server stops. Telemetry and the dashboard
 * never mix with another project's or with `~/.maple/data`.
 *
 * The browser bundle gets the server's URL as `import.meta.env.VITE_MAPLE_ENDPOINT`; pass it to the
 * SDK as `endpoint`. `vite build`, `vite preview` and Vitest are left alone.
 */
export const mapleLocal = (options: MapleLocalOptions = {}): Plugin => {
	// Each resolved config holds one reference until its dev server closes. A restart resolves the
	// config again, often with this same plugin object, before the old server closes.
	const held: Array<string> = []
	const failures: Array<MapleLocalStartError> = []
	let closeHookSeen = false
	const releaseOne = async () => {
		const key = held.shift()
		if (key !== undefined) await runHook(release(key))
	}
	return {
		name: "maple:local",
		apply: (_, env) =>
			env.command === "serve" &&
			env.isPreview !== true &&
			// @effect-diagnostics-next-line processEnv:off -- Vitest loads the same config; it gets no server
			process.env.VITEST === undefined,
		async config(config) {
			const root = resolve(config.root ?? process.cwd())
			const result = await runHook(Effect.result(acquire(options, root)))
			if (result._tag === "Failure") {
				failures.push(result.failure)
				return
			}
			const { key, running } = result.success
			held.push(key)
			if (options.serverEnv !== false) {
				// @effect-diagnostics-next-line processEnv:off -- hands the URL to server code in this process
				process.env.MAPLE_ENDPOINT = running.url
				// @effect-diagnostics-next-line processEnv:off -- hands the URL to server code in this process
				process.env.OTEL_EXPORTER_OTLP_ENDPOINT = running.url
			}
			return { define: { "import.meta.env.VITE_MAPLE_ENDPOINT": encodeJson(running.url) } }
		},
		configureServer(server: ViteDevServer) {
			const logger = server.config.logger
			const failure = failures.shift()
			if (failure !== undefined) {
				logger.error(`[maple] the local server was not started: ${failure.message}`)
				return
			}
			const running = registry.get(held[held.length - 1] ?? "")
			if (running === undefined) return
			const printUrls = server.printUrls.bind(server)
			server.printUrls = () => {
				printUrls()
				printUrl(logger, running.url)
			}
			// Vite 8 reports closes and restarts through `closeServer`; before it, both went through here.
			const close = server.close.bind(server)
			server.close = async () => {
				await close()
				if (!closeHookSeen) await releaseOne()
			}
			void runHook(Effect.result(Deferred.await(running.ready))).then((result) => {
				if (result._tag === "Failure")
					logger.error(`[maple] ${result.failure.message}`, { timestamp: true })
			})
		},
		async closeServer() {
			closeHookSeen = true
			await releaseOne()
		},
	}
}
