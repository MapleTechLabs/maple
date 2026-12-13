import { imul } from "@maple/math"
import { type ChildProcess, spawn } from "node:child_process"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync } from "node:fs"
import { createServer } from "node:net"
import { basename, dirname, join, resolve } from "node:path"
import {
	Number as Num,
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
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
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
		imul(h ^ byte, 0x01000193),
	)
	return Num.sum(41_000, Num.remainder(hash >>> 0, 1_000))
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

const ACCESS_TOKEN_ENV = "MAPLE_LOCAL_ACCESS_TOKEN"
/** Settings a shell may carry for a shared `maple start`; this server is loopback-only and open. */
const STRIPPED_ENV = [
	"MAPLE_LOCAL_BIND_HOST",
	"MAPLE_LOCAL_ADVERTISE_HOST",
	ACCESS_TOKEN_ENV,
	"MAPLE_LOCAL_INGEST_KEY",
] as const

const isLoopbackUrl = (url: string) =>
	URL.canParse(url) && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)

/** `token` is sent only to a loopback URL, and redirects are never followed. */
const fetchStatus = (url: string, token: Option.Option<string> = Option.none()) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const request = HttpClientRequest.get(`${url}/local/status`)
		const response = yield* client
			.execute(
				Option.isSome(token) && isLoopbackUrl(url)
					? HttpClientRequest.bearerToken(request, token.value)
					: request,
			)
			.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }))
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
		// A server started with an access token guards /local/status too.
		const token = yield* Config.option(Config.String(ACCESS_TOKEN_ENV))
		const status = yield* fetchStatus(url, token)
		const sameStore = Option.exists(
			status,
			(s) =>
				s.pid === discovery.value.pid && s.dataDir != null && resolve(s.dataDir) === resolve(dataDir),
		)
		return sameStore ? Option.some(url) : Option.none<string>()
	}).pipe(Effect.orElseSucceed(() => Option.none<string>()))

interface Running {
	readonly _tag: "Running"
	readonly key: string
	readonly url: string
	/** Undefined for a server this process found already running: it is not ours to stop. */
	readonly child: ChildProcess | undefined
	/** Settles once the server answers, or with why it never will. */
	readonly ready: Deferred.Deferred<void, MapleLocalStartError>
	refs: number
	pendingStop: Fiber.Fiber<void> | undefined
	/** `Stopping` once the grace stop has fired: it left the registry and takes no new leases. */
	state: "Running" | "Stopping"
}

/** Holds the key while one acquirer starts or adopts a server; the others wait on `result`. */
interface Starting {
	readonly _tag: "Starting"
	/** Leases taken while starting, handed to the server once it is up. */
	refs: number
	readonly result: Deferred.Deferred<Running, MapleLocalStartError>
}

// Shared across plugin instances: a Vite restart reloads the config and makes a new plugin, but this
// module stays loaded from node_modules.
const registry = new Map<string, Starting | Running>()

let exitHookInstalled = false
const stopOnExit = () => {
	if (exitHookInstalled) return
	exitHookInstalled = true
	// SIGTERM lets the server checkpoint and close its store; it carries on after this process exits.
	process.once("exit", () =>
		Arr.forEach(Arr.fromIterable(registry.values()), (r) => {
			if (r._tag === "Running") r.child?.kill("SIGTERM")
		}),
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

/** The dev server's environment, without the update check a child has no terminal to show and
 * without settings that would move this server off loopback or lock it. */
const childEnv = (): NodeJS.ProcessEnv => {
	// @effect-diagnostics-next-line processEnv:off -- the child inherits the dev server's environment
	const env: NodeJS.ProcessEnv = { ...process.env, MAPLE_NO_UPDATE_CHECK: "1" }
	Arr.forEach(STRIPPED_ENV, (name) => {
		delete env[name]
	})
	return env
}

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
		const loopback = ["--host", "127.0.0.1", "--advertise-host", "127.0.0.1"]
		const child = spawn(command, ["start", ...loopback, "--port", String(port), ...store, "--offline"], {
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
		return {
			_tag: "Running",
			key,
			url,
			child,
			ready,
			refs: 0,
			pendingStop: undefined,
			state: "Running",
		} satisfies Running
	})

const adopt = (key: string, url: string) =>
	Effect.gen(function* () {
		const ready = yield* Deferred.make<void, MapleLocalStartError>()
		yield* Deferred.succeed(ready, undefined)
		return {
			_tag: "Running",
			key,
			url,
			child: undefined,
			ready,
			refs: 0,
			pendingStop: undefined,
			state: "Running",
		} satisfies Running
	})

/** Takes a lease on `running` before any yield, so a grace stop that fires meanwhile keeps it. */
const lease = (running: Running) =>
	Effect.gen(function* () {
		running.refs = Num.increment(running.refs)
		const pending = running.pendingStop
		running.pendingStop = undefined
		if (pending !== undefined) yield* Fiber.interrupt(pending)
		return running
	})

/** Claims `key` with a `Starting` entry, then starts or adopts its server. */
const startFor = (options: MapleLocalOptions, root: string, key: string, dataDir: string) =>
	Effect.gen(function* () {
		const starting: Starting = { _tag: "Starting", refs: 1, result: Deferred.makeUnsafe() }
		registry.set(key, starting)
		const exit = yield* Effect.gen(function* () {
			const adopted = options.mode === "memory" ? Option.none<string>() : yield* findRunning(dataDir)
			return Option.isSome(adopted)
				? yield* adopt(key, adopted.value)
				: yield* startServer(options, root, key)
		}).pipe(Effect.exit)
		if (exit._tag === "Success") {
			exit.value.refs = starting.refs
			if (registry.get(key) === starting) registry.set(key, exit.value)
		} else if (registry.get(key) === starting) registry.delete(key)
		yield* Deferred.done(starting.result, exit)
		return yield* exit
	})

const acquire = (
	options: MapleLocalOptions,
	root: string,
): Effect.Effect<Running, MapleLocalStartError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const memory = options.mode === "memory"
		const dataDir = resolve(root, options.dataDir ?? ".maple/local/data")
		const key = memory ? `memory:${root}` : dataDir
		const existing = registry.get(key)
		if (existing === undefined) return yield* startFor(options, root, key, dataDir)
		if (existing._tag === "Starting") {
			existing.refs = Num.increment(existing.refs)
			// A failed shared start already cleared its claim, so retry with this caller's own options.
			return yield* Deferred.await(existing.result).pipe(Effect.catch(() => acquire(options, root)))
		}
		// A `Stopping` entry takes no new leases, even one an edit left registered.
		if (existing.state === "Stopping") {
			registry.delete(key)
			return yield* acquire(options, root)
		}
		const child = existing.child
		if (child !== undefined) {
			// A server stopped by a signal has only `signalCode` set.
			if (child.exitCode === null && child.signalCode === null) return yield* lease(existing)
			existing.state = "Stopping"
			return yield* startFor(options, root, key, dataDir)
		}
		// One another process started is ours only to use, so ask its discovery file again whether it
		// still runs, holding a lease meanwhile.
		yield* lease(existing)
		const stillRunning = yield* findRunning(dataDir)
		// Another acquisition may have invalidated it while this one asked.
		if (existing.state === "Running" && Option.contains(stillRunning, existing.url)) return existing
		existing.refs = Num.decrement(existing.refs)
		existing.state = "Stopping"
		if (registry.get(key) === existing) registry.delete(key)
		return yield* acquire(options, root)
	})

/** Releases one dev server's lease on exactly the server it acquired, which a restart may have
 * replaced in the registry. */
const release = (running: Running) =>
	Effect.gen(function* () {
		running.refs = Num.decrement(running.refs)
		if (running.refs > 0) return
		running.pendingStop = yield* Effect.sleep(RELEASE_GRACE).pipe(
			Effect.andThen(
				Effect.sync(() => {
					if (running.refs > 0) return
					running.state = "Stopping"
					if (registry.get(running.key) === running) registry.delete(running.key)
					running.child?.kill("SIGTERM")
					if (envOwner === running) restoreServerEnv()
				}),
			),
			Effect.forkDetach,
		)
	})

const ENDPOINT_ENV = ["MAPLE_ENDPOINT", "OTEL_EXPORTER_OTLP_ENDPOINT"] as const
/** The endpoint variables as they were before the first override, restored when it ends. */
let savedServerEnv: Option.Option<ReadonlyArray<readonly [string, string | undefined]>> = Option.none()
/** The server the variables point at. The process has one set, so only one project gets them. */
let envOwner: Running | undefined

/** Points the endpoint variables at `running`, unless another project's live server holds them. */
const setServerEnv = (running: Running): boolean => {
	if (envOwner !== undefined && envOwner.key !== running.key && registry.get(envOwner.key) === envOwner)
		return false
	envOwner = running
	if (Option.isNone(savedServerEnv))
		// @effect-diagnostics-next-line processEnv:off -- remembers the dev process's own endpoint settings
		savedServerEnv = Option.some(Arr.map(ENDPOINT_ENV, (name) => [name, process.env[name]] as const))
	Arr.forEach(ENDPOINT_ENV, (name) => {
		// @effect-diagnostics-next-line processEnv:off -- hands the URL to server code in this process
		process.env[name] = running.url
	})
	return true
}

function restoreServerEnv() {
	if (Option.isNone(savedServerEnv)) return
	Arr.forEach(savedServerEnv.value, ([name, value]) => {
		// @effect-diagnostics-next-line processEnv:off -- puts back the dev process's own endpoint settings
		if (value === undefined) delete process.env[name]
		// @effect-diagnostics-next-line processEnv:off -- puts back the dev process's own endpoint settings
		else process.env[name] = value
	})
	savedServerEnv = Option.none()
	envOwner = undefined
}

/** Requests for the store, its log and its tokens. Vite serves files under its root, and a
 * plugin's `server.fs.deny` would replace Vite's own list, so this refuses them first. */
const isStorePath = (url: string | undefined, storeDirs: ReadonlyArray<string>) => {
	const pathname = Str.split(url ?? "", "?")[0] ?? ""
	const decoded = Effect.runSync(
		Effect.try({ try: () => decodeURIComponent(pathname), catch: () => pathname }).pipe(
			Effect.orElseSucceed(() => pathname),
		),
	)
	const segments = Str.split(Str.replace(/\\/g, "/")(decoded), "/")
	return Arr.contains(segments, ".maple") || Arr.some(storeDirs, (dir) => Str.includes(dir)(decoded))
}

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
	const held: Array<Running> = []
	const failures: Array<MapleLocalStartError> = []
	const envNotices: Array<string> = []
	let closeHookSeen = false
	const releaseOne = async () => {
		const running = held.shift()
		if (running !== undefined) await runHook(release(running))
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
			const running = result.success
			held.push(running)
			if (options.serverEnv === false) {
				if (envOwner?.key === running.key) restoreServerEnv()
			} else if (!setServerEnv(running)) {
				envNotices.push(
					`MAPLE_ENDPOINT and OTEL_EXPORTER_OTLP_ENDPOINT already point at ${envOwner?.url ?? "another project's server"} for another project in this process; server code here reports there. Set its endpoint yourself to ${running.url}.`,
				)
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
			const running = held[Num.decrement(held.length)]
			if (running === undefined) return
			Arr.forEach(envNotices.splice(0), (notice) => logger.warn(`[maple] ${notice}`))
			const root = server.config.root
			const storeDir = dirname(resolve(root, options.dataDir ?? ".maple/local/data"))
			const storeDirs =
				Str.startsWith(root)(storeDir) && storeDir !== root ? [Str.slice(root.length)(storeDir)] : []
			server.middlewares.use((req, res, next) => {
				if (!isStorePath(req.url, storeDirs)) return next()
				res.statusCode = 403
				res.end()
			})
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
