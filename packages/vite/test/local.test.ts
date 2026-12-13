import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { DateTime, Array as Arr, String as Str } from "effect"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLogger, createServer, type ViteDevServer } from "vite"
import { mapleLocal, type MapleLocalOptions } from "../src/index"

// A stand-in for the Maple CLI: answers /local/status like `maple start`, records its argv, and
// notes when it is stopped. FAKE_MAPLE_EXIT makes it fail at start the way a refused start does.
const FAKE_MAPLE = `#!/usr/bin/env node
const http = require("node:http")
const fs = require("node:fs")
const args = process.argv.slice(2)
const record = process.env.FAKE_MAPLE_RECORD
const env = { bindHost: process.env.MAPLE_LOCAL_BIND_HOST ?? null, token: process.env.MAPLE_LOCAL_ACCESS_TOKEN ?? null }
fs.appendFileSync(record, JSON.stringify({ pid: process.pid, args, env }) + "\\n")
if (process.env.FAKE_MAPLE_EXIT) {
	console.error("the store was not closed cleanly")
	process.exit(78)
}
const port = Number(args[args.indexOf("--port") + 1])
const dataDir = args.includes("--data-dir") ? args[args.indexOf("--data-dir") + 1] : null
const server = http.createServer((req, res) => {
	res.setHeader("content-type", "application/json")
	res.end(JSON.stringify({ service: "maple-local", pid: process.pid, url: "http://127.0.0.1:" + port, dataDir }))
})
server.listen(port, "127.0.0.1")
process.on("SIGTERM", () => {
	fs.appendFileSync(record, JSON.stringify({ pid: process.pid, stopped: true }) + "\\n")
	process.exit(0)
})
`

interface Row {
	readonly pid: number
	readonly args?: Array<string>
	readonly env?: { readonly bindHost: string | null; readonly token: string | null }
	readonly stopped?: boolean
}

let root = ""
let record = ""
let fake = ""
let servers: Array<ViteDevServer> = []
let others: Array<Server> = []
let errors: Array<string> = []
const vitest = process.env.VITEST
const SCRUBBED = [
	"MAPLE_ENDPOINT",
	"OTEL_EXPORTER_OTLP_ENDPOINT",
	"MAPLE_LOCAL_BIND_HOST",
	"MAPLE_LOCAL_ACCESS_TOKEN",
] as const
const killedPids: Array<number> = []

const recorded = (): Array<Row> =>
	existsSync(record)
		? Arr.map(
				Arr.filter(Str.split(readFileSync(record, "utf8"), "\n"), (line) => line !== ""),
				(line): Row => JSON.parse(line),
			)
		: []
const starts = () => Arr.filter(recorded(), (row) => row.args !== undefined)
const stops = () => Arr.filter(recorded(), (row) => row.stopped === true)

const waitFor = async (check: () => boolean, ms = 8_000) => {
	const deadline = DateTime.nowUnsafe().epochMilliseconds + ms
	while (!check()) {
		if (DateTime.nowUnsafe().epochMilliseconds > deadline) throw new Error("timed out waiting")
		await new Promise((r) => setTimeout(r, 50))
	}
}

const startVite = async (options: MapleLocalOptions) => {
	const logger = createLogger("silent")
	logger.error = (message) => errors.push(message)
	const server = await createServer({
		root,
		configFile: false,
		customLogger: logger,
		server: { port: 0, ws: false },
		plugins: [mapleLocal({ command: fake, ...options })],
	})
	servers.push(server)
	return server
}

/** The value the browser bundle sees for `import.meta.env.VITE_MAPLE_ENDPOINT`. */
const browserEndpoint = async (server: ViteDevServer) => {
	const result = await server.transformRequest("/src/main.js")
	return /"VITE_MAPLE_ENDPOINT": (".*?")/.exec(result?.code ?? "")?.[1]
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "maple-vite-local-"))
	mkdirSync(join(root, "src"))
	writeFileSync(join(root, "src/main.js"), "export const ENDPOINT = import.meta.env.VITE_MAPLE_ENDPOINT\n")
	record = join(root, "record.ndjson")
	fake = join(root, "fake-maple")
	writeFileSync(fake, FAKE_MAPLE)
	chmodSync(fake, 0o755)
	process.env.FAKE_MAPLE_RECORD = record
	// The plugin stays out of Vitest runs; these tests are the exception.
	delete process.env.VITEST
	Arr.forEach(SCRUBBED, (name) => {
		delete process.env[name]
	})
	delete process.env.FAKE_MAPLE_EXIT
	errors = []
})

afterEach(async () => {
	await Promise.all(Arr.map(servers, (server) => server.close()))
	Arr.forEach(others, (server) => server.close())
	// Let the release grace run out so no fake outlives its test.
	if (process.env.FAKE_MAPLE_EXIT === undefined)
		await waitFor(() => stops().length + killedPids.length >= starts().length).catch(() => undefined)
	killedPids.length = 0
	servers = []
	others = []
	process.env.VITEST = vitest
	rmSync(root, { recursive: true, force: true })
})

describe("mapleLocal", () => {
	it("starts a server on the project's own store and hands its URL to the app", async () => {
		const server = await startVite({})
		await waitFor(() => starts().length > 0)
		const args = starts()[0]?.args ?? []
		const port = args[args.indexOf("--port") + 1]

		expect(args).toEqual([
			"start",
			"--host",
			"127.0.0.1",
			"--advertise-host",
			"127.0.0.1",
			"--port",
			port,
			"--data-dir",
			join(root, ".maple/local/data"),
			"--offline",
		])
		expect(await browserEndpoint(server)).toBe(JSON.stringify(`http://127.0.0.1:${port}`))
		expect(process.env.MAPLE_ENDPOINT).toBe(`http://127.0.0.1:${port}`)
		expect(process.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe(`http://127.0.0.1:${port}`)
	})

	it("keeps telemetry for one run in memory mode", async () => {
		await startVite({ mode: "memory" })
		await waitFor(() => starts().length > 0)
		expect(starts()[0]?.args).toContain("--in-memory")
		expect(starts()[0]?.args).not.toContain("--data-dir")
	})

	it("stops the server once the dev server closes", async () => {
		const server = await startVite({})
		await waitFor(() => starts().length > 0)
		await server.close()
		await waitFor(() => stops().length > 0)
		expect(stops()).toHaveLength(1)
	})

	it("keeps the same server across a dev server restart, and stops it after the last close", async () => {
		const server = await startVite({})
		await waitFor(() => starts().length > 0)
		await server.restart()
		await new Promise((r) => setTimeout(r, 2_500))
		expect(starts()).toHaveLength(1)
		expect(stops()).toEqual([])

		await server.close()
		await waitFor(() => stops().length > 0)
		expect(stops()).toHaveLength(1)
	})

	it("reports a refused start with the end of the server's log, and the dev server keeps running", async () => {
		process.env.FAKE_MAPLE_EXIT = "1"
		const server = await startVite({})
		await waitFor(() => errors.length > 0)
		expect(errors[0]).toContain("exited (code 78)")
		expect(errors[0]).toContain("the store was not closed cleanly")
		expect(await browserEndpoint(server)).toMatch(/^"http:\/\/127\.0\.0\.1:\d+"$/)
	})

	it("says how to install the CLI when it is missing", async () => {
		await startVite({ command: join(root, "no-such-maple") })
		await waitFor(() => errors.length > 0)
		expect(errors[0]).toContain("brew install Makisuo/tap/maple")
	})

	it("uses a server already running on the project's store instead of starting another", async () => {
		const dataDir = join(root, ".maple/local/data")
		const running = createHttpServer((_, res) =>
			res.end(JSON.stringify({ service: "maple-local", pid: 4242, dataDir })),
		)
		others.push(running)
		await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve))
		const address = running.address()
		const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : 0}`
		mkdirSync(dataDir, { recursive: true })
		writeFileSync(
			join(root, ".maple/local/maple-server.json"),
			JSON.stringify({ pid: 4242, url, dataDir }),
		)

		const server = await startVite({})
		expect(await browserEndpoint(server)).toBe(JSON.stringify(url))
		expect(starts()).toEqual([])
	})

	it("keeps a replacement server when the first start failed and Vite restarts", async () => {
		process.env.FAKE_MAPLE_EXIT = "1"
		const server = await startVite({})
		await waitFor(() => errors.length > 0)
		delete process.env.FAKE_MAPLE_EXIT
		await server.restart()
		await waitFor(() => starts().length === 2)
		await new Promise((r) => setTimeout(r, 2_500))
		expect(stops()).toEqual([])
	})

	it("starts a new server on restart when the old one was killed", async () => {
		const server = await startVite({})
		await waitFor(() => starts().length > 0)
		const pid = starts()[0]?.pid ?? 0
		process.kill(pid, "SIGKILL")
		killedPids.push(pid)
		await new Promise((r) => setTimeout(r, 300))
		await server.restart()
		await waitFor(() => starts().length === 2)
		expect(starts()[1]?.pid).not.toBe(pid)
	})

	it("keeps the server on loopback and open whatever the shell says", async () => {
		process.env.MAPLE_LOCAL_BIND_HOST = "0.0.0.0"
		process.env.MAPLE_LOCAL_ACCESS_TOKEN = "a-token-of-sixteen-chars"
		await startVite({})
		await waitFor(() => starts().length > 0)
		expect(starts()[0]?.env).toEqual({ bindHost: null, token: null })
	})

	it("puts the dev process's endpoint variables back once the server stops", async () => {
		process.env.MAPLE_ENDPOINT = "https://ingest.example.com"
		const server = await startVite({})
		await waitFor(() => starts().length > 0)
		expect(process.env.MAPLE_ENDPOINT).toMatch(/^http:\/\/127\.0\.0\.1:/)
		await server.close()
		await waitFor(() => stops().length > 0)
		expect(process.env.MAPLE_ENDPOINT).toBe("https://ingest.example.com")
		expect(process.env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined()
	})

	it("refuses to serve the store's files from the dev server", async () => {
		const server = await startVite({})
		await waitFor(() => starts().length > 0)
		mkdirSync(join(root, ".maple/local"), { recursive: true })
		writeFileSync(join(root, ".maple/local/data.maintenance-token"), "secret")
		await server.listen()
		const base = server.resolvedUrls?.local[0] ?? ""
		const status = (path: string) => fetch(new URL(path, base)).then((r) => r.status)
		expect(await status("/.maple/local/data.maintenance-token")).toBe(403)
		expect(await status("/%2Emaple/local/data.maintenance-token")).toBe(403)
		expect(await status(`/@fs${root}/.maple/local/data.maintenance-token`)).toBe(403)
		expect(await status("/src/main.js")).toBe(200)
	})

	it("reuses a running server that guards its routes with an access token", async () => {
		process.env.MAPLE_LOCAL_ACCESS_TOKEN = "a-token-of-sixteen-chars"
		const dataDir = join(root, ".maple/local/data")
		const running = createHttpServer((req, res) => {
			if (req.headers.authorization !== "Bearer a-token-of-sixteen-chars") {
				res.statusCode = 401
				res.end()
				return
			}
			res.end(JSON.stringify({ service: "maple-local", pid: 4243, dataDir }))
		})
		others.push(running)
		await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve))
		const address = running.address()
		const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : 0}`
		mkdirSync(dataDir, { recursive: true })
		writeFileSync(
			join(root, ".maple/local/maple-server.json"),
			JSON.stringify({ pid: 4243, url, dataDir }),
		)

		const server = await startVite({})
		expect(await browserEndpoint(server)).toBe(JSON.stringify(url))
		expect(starts()).toEqual([])
	})

	it("leaves the endpoint variables to the first project when a second one shares the process", async () => {
		const first = await startVite({})
		await waitFor(() => starts().length > 0)
		const firstEndpoint = process.env.MAPLE_ENDPOINT
		const warnings: Array<string> = []
		const other = mkdtempSync(join(tmpdir(), "maple-vite-local-other-"))
		const logger = createLogger("silent")
		logger.warn = (message) => warnings.push(message)
		const second = await createServer({
			root: other,
			configFile: false,
			customLogger: logger,
			server: { port: 0, ws: false },
			plugins: [mapleLocal({ command: fake })],
		})
		servers.push(second)
		await waitFor(() => starts().length === 2)
		expect(process.env.MAPLE_ENDPOINT).toBe(firstEndpoint)
		expect(warnings[0]).toContain(firstEndpoint ?? "")
		await Promise.all([first.close(), second.close()])
		servers = []
		await waitFor(() => stops().length === 2)
		rmSync(other, { recursive: true, force: true })
	})

	it("starts its own server on restart once a reused server has gone", async () => {
		const dataDir = join(root, ".maple/local/data")
		const running = createHttpServer((_, res) =>
			res.end(JSON.stringify({ service: "maple-local", pid: 4244, dataDir })),
		)
		await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve))
		const address = running.address()
		const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : 0}`
		mkdirSync(dataDir, { recursive: true })
		writeFileSync(
			join(root, ".maple/local/maple-server.json"),
			JSON.stringify({ pid: 4244, url, dataDir }),
		)

		const server = await startVite({})
		expect(await browserEndpoint(server)).toBe(JSON.stringify(url))
		await new Promise<void>((resolve) => running.close(() => resolve()))
		await server.restart()
		await waitFor(() => starts().length === 1)
		expect(await browserEndpoint(server)).not.toBe(JSON.stringify(url))
	})

	it("drops a reused server that another dev server found gone while this one was still asking", async () => {
		const dataDir = join(root, ".maple/local/data")
		// After the first answer, the next one is slow but says it runs; later ones say it has gone.
		let answered = 0
		const running = createHttpServer((_, res) => {
			answered += 1
			const body = JSON.stringify({ service: "maple-local", pid: 4245, dataDir })
			if (answered === 1) {
				res.end(body)
				return
			}
			if (answered === 2) {
				setTimeout(() => res.end(body), 500)
				return
			}
			res.statusCode = 404
			res.end()
		})
		others.push(running)
		await new Promise<void>((resolve) => running.listen(0, "127.0.0.1", resolve))
		const address = running.address()
		const url = `http://127.0.0.1:${typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : 0}`
		mkdirSync(dataDir, { recursive: true })
		writeFileSync(
			join(root, ".maple/local/maple-server.json"),
			JSON.stringify({ pid: 4245, url, dataDir }),
		)

		const [first, second] = await Promise.all([startVite({}), startVite({})])
		expect(await browserEndpoint(first)).toBe(JSON.stringify(url))
		await Promise.all([first.restart(), second.restart()])
		await waitFor(() => starts().length === 1)
		expect(await browserEndpoint(first)).not.toBe(JSON.stringify(url))
		expect(await browserEndpoint(second)).toBe(await browserEndpoint(first))
	}, 15_000)

	it("starts one server when two dev servers in one process start on the same store at once", async () => {
		const [first, second] = await Promise.all([startVite({}), startVite({})])
		await waitFor(() => starts().length > 0)
		await new Promise((r) => setTimeout(r, 500))
		expect(starts()).toHaveLength(1)
		expect(await browserEndpoint(second)).toBe(await browserEndpoint(first))

		await first.close()
		await new Promise((r) => setTimeout(r, 2_500))
		expect(stops()).toEqual([])
		await second.close()
		await waitFor(() => stops().length > 0)
		expect(stops()).toHaveLength(1)
	}, 15_000)

	it("lets a second dev server start on its own free port when the shared start's port is taken", async () => {
		const taken = createHttpServer()
		others.push(taken)
		await new Promise<void>((resolve) => taken.listen(0, "127.0.0.1", resolve))
		const address = taken.address()
		const takenPort =
			typeof address === "object" && address !== null ? (address satisfies AddressInfo).port : 0
		const free = createHttpServer()
		await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve))
		const freeAddress = free.address()
		const freePort =
			typeof freeAddress === "object" && freeAddress !== null
				? (freeAddress satisfies AddressInfo).port
				: 0
		await new Promise<void>((resolve) => free.close(() => resolve()))

		const [first, second] = await Promise.all([
			startVite({ port: takenPort }),
			startVite({ port: freePort }),
		])
		await waitFor(() => starts().length > 0)
		const args = starts()[0]?.args ?? []
		expect(args[args.indexOf("--port") + 1]).toBe(String(freePort))
		expect(starts()).toHaveLength(1)
		expect(await browserEndpoint(second)).toBe(JSON.stringify(`http://127.0.0.1:${freePort}`))
		expect(await browserEndpoint(first)).not.toBe(JSON.stringify(`http://127.0.0.1:${takenPort}`))
	}, 15_000)
})
