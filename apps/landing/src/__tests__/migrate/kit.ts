/**
 * Runs the real `run.mjs` as a customer's agent does: installed into a repository's
 * `.maple-migration` folder, as its own process, against fakes on local ports.
 */
import { spawn } from "node:child_process"
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { onTestFinished } from "vitest"
import { clockShift, setClock } from "./clock.mjs"

const KIT = fileURLToPath(new URL("../../../../../skills/maple-migrate/", import.meta.url))
export const shipped = (adapter: string) => join(KIT, "scripts/adapters", adapter)
export const here = (file: string) => fileURLToPath(new URL(file, import.meta.url))

// Tests run at noon UTC, or at TEST_TIME such as 01:05, whatever the time is outside.
if (process.env.VITEST) {
	setClock(
		new Date(
			`${new Date().toISOString().slice(0, 10)}T${process.env.TEST_TIME ?? "12:00"}:00Z`,
		).getTime(),
	)
}

/** When to clean up: the end of the test, or what `scripts/migration-e2e.ts` hands in. */
export type AtEnd = (cleanUp: () => void) => void

/** Serves a `fetch` handler, such as a vendor fake's, on a local port until the end. */
export const serve = async (
	handler: (request: Request) => Promise<Response>,
	atEnd: AtEnd = onTestFinished,
): Promise<string> => {
	const answer = async (incoming: IncomingMessage, outgoing: ServerResponse) => {
		const chunks = await Readable.from(incoming).toArray()
		const request = new Request(new URL(incoming.url ?? "/", "http://localhost"), {
			method: incoming.method ?? "GET",
			headers: Rec.filter(incoming.headers, Str.isString),
			...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : undefined),
		})
		const response = await handler(request)
		if (response.headers.get("x-test-drop") === "1") {
			incoming.socket.destroy()
			return
		}
		outgoing.writeHead(response.status, Rec.fromEntries(response.headers.entries()))
		outgoing.end(Buffer.from(await response.arrayBuffer()))
	}
	const server = createServer((incoming, outgoing) => void answer(incoming, outgoing))
	await new Promise<void>((listening) => server.listen(0, "127.0.0.1", listening))
	atEnd(() => {
		server.closeAllConnections()
		server.close()
	})
	// SAFETY: a TCP server that listens has an address with a port.
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** Days of history an adapter counts from its oldest record on. It depends on the time of day. */
export const daysSince = (oldest: Date) => Math.ceil((Date.now() - oldest.getTime()) / 86_400_000)

/** An answer the server never gives: the connection drops. */
export const dropped = () => new Response(null, { headers: { "x-test-drop": "1" } })

export interface Ran {
	readonly code: number | null
	readonly output: string
}

export interface Repository {
	readonly path: (file: string) => string
	readonly read: (file: string) => string
	readonly write: (file: string, text: string) => void
	/** Runs the runner. `env` is all it sees next to PATH. Aborting `kill` kills it, as a crash does. */
	readonly run: (
		args: ReadonlyArray<string>,
		env?: Readonly<Record<string, string>>,
		kill?: AbortSignal,
	) => Promise<Ran>
}

/** A repository with the runner and these adapters in it. */
export const repository = (
	adapters: ReadonlyArray<string>,
	runtime = "node",
	atEnd: AtEnd = onTestFinished,
): Repository => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "maple-migrate-")))
	atEnd(() => rmSync(root, { recursive: true, force: true }))
	mkdirSync(join(root, ".maple-migration"))
	writeFileSync(join(root, ".gitignore"), "node_modules")
	copyFileSync(join(KIT, "scripts/run.mjs"), join(root, ".maple-migration/run.mjs"))
	for (const adapter of adapters) {
		copyFileSync(adapter, join(root, ".maple-migration", basename(adapter)))
	}
	return {
		path: (file) => join(root, file),
		read: (file) => readFileSync(join(root, file), "utf8"),
		write: (file, text) => writeFileSync(join(root, file), text),
		run: (args, env = {}, kill) =>
			new Promise((ended) => {
				const clock = !process.env.VITEST
					? []
					: [runtime === "bun" ? "--preload" : "--import", here("clock.mjs")]
				const child = spawn(runtime, [...clock, ".maple-migration/run.mjs", ...args], {
					cwd: root,
					env: { PATH: process.env.PATH ?? "", CLOCK_SHIFT_MS: String(clockShift()), ...env },
					killSignal: "SIGKILL",
					...(kill ? { signal: kill } : undefined),
				})
				// Aborting reports an error next to `close`.
				child.on("error", () => {})
				const chunks: Array<string> = []
				child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk.toString()))
				child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk.toString()))
				child.on("close", (code) => ended({ code, output: Arr.join(chunks, "") }))
			}),
	}
}
