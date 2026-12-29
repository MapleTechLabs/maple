import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { json } from "node:stream/consumers"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it } from "vitest"

// No PR preview deploys the scraper, so this is the only run of the prd bundle before a deploy.
it("starts from the deploy bundle and connects its probes", async () => {
	const outdir = mkdtempSync(join(tmpdir(), "maple-scraper-bundle-"))
	const report = Promise.withResolvers<unknown>()
	const api = createServer((request, response) => {
		if (request.url === "/v2/probe_reports") void json(request).then(report.resolve, report.reject)
		const idle = { service: "scraper", environment: "test", snapshot: { revision: 0, target: null } }
		response.setHeader("content-type", "application/json").end(JSON.stringify(idle))
	}).listen(0, "127.0.0.1")
	try {
		await once(api, "listening")
		// SAFETY: a server listening on TCP has an AddressInfo.
		const origin = `http://127.0.0.1:${(api.address() as AddressInfo).port}`
		const entry = fileURLToPath(new URL("./main.ts", import.meta.url))
		const outfile = join(outdir, "scraper.js")
		await promisify(execFile)("bun", ["build", entry, "--target=bun", "--outfile", outfile], {
			timeout: 30_000,
		})
		const scraper = spawn("bun", [outfile], {
			cwd: outdir,
			stdio: "ignore",
			env: {
				PATH: process.env.PATH,
				// Per process, so parallel checkouts do not collide.
				PORT: String(20_000 + (process.pid % 12_000)),
				MAPLE_API_URL: origin,
				MAPLE_INGEST_URL: origin,
				MAPLE_ENVIRONMENT: "test",
				MAPLE_PROBE_API_URL: origin,
				MAPLE_PROBE_SDK_KEY: "test",
			},
		})
		// Shorter than the test's own limit, which would skip the cleanup below.
		const timer = setTimeout(() => report.reject(new Error("No probe report arrived")), 8000)
		scraper.once("exit", (code) => report.reject(new Error(`The scraper exited with ${code}`)))
		try {
			await expect(report.promise).resolves.toMatchObject({
				service: "scraper",
				environment: "test",
				revision: 0,
			})
		} finally {
			clearTimeout(timer)
			scraper.kill("SIGKILL")
		}
	} finally {
		api.close()
		rmSync(outdir, { recursive: true, force: true })
	}
}, 40_000)
