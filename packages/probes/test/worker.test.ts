import { execFile, spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { expect, it, onTestFinished, vi } from "vitest"
import workerd from "workerd"

it("captures and stops in a Worker, which has no background work and no Node APIs", async () => {
	const dir = mkdtempSync(join(tmpdir(), "maple-worker-"))
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
	const maple = { snapshot: JSON.stringify({ revision: 0, target: null }) }
	let reports = 0
	const api = createServer((request, response) => {
		if (request.method === "POST") reports++
		response.end(`{"service":"worker","environment":"test","snapshot":${maple.snapshot}}`)
	}).listen(0, "127.0.0.1")
	onTestFinished(() => void api.close())
	await once(api, "listening")
	const address = api.address()
	if (address === null || typeof address === "string") throw new Error("Expected loopback port")
	const entry = fileURLToPath(new URL("./worker-app.ts", import.meta.url))
	await promisify(execFile)("bun", [
		"build",
		entry,
		"--target=browser",
		"--outfile",
		join(dir, "worker.js"),
	])
	// No compatibility flags: a node: import would fail to start.
	writeFileSync(
		join(dir, "config.capnp"),
		`using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name = "main", worker = (
      modules = [(name = "worker.js", esModule = embed "worker.js")],
      compatibilityDate = "2024-09-01",
      bindings = [(name = "API_URL", text = "http://127.0.0.1:${address.port}")],
      globalOutbound = "network"
    )),
    (name = "network", network = (allow = ["private", "local"]))
  ],
  sockets = [(name = "http", address = "127.0.0.1:0", http = (), service = "main")]
);`,
	)
	const worker = spawn(workerd, ["serve", "--control-fd=3", join(dir, "config.capnp")], {
		stdio: ["ignore", "inherit", "inherit", "pipe"],
	})
	try {
		const control = worker.stdio[3]
		if (!control) throw new Error("Expected a control pipe")
		const [started] = await once(control, "data")
		const port = /"port":(\d+)/.exec(String(started))?.[1]
		const request = async () => (await fetch(`http://127.0.0.1:${port}`)).text()
		expect(await request()).toBe("[]")
		maple.snapshot = JSON.stringify({
			revision: 1,
			target: "checkout.charge",
			parameter: "provider",
			max_events: 100,
			expires_at_ms: Date.now() + 60_000,
		})
		await vi.waitFor(async () =>
			expect(JSON.parse(await request())).toEqual([
				{
					name: "maple.probe",
					attributes: {
						"maple.probe.target": "checkout.charge",
						"maple.probe.revision": 1,
						"maple.probe.arg.provider": "stripe",
					},
				},
			]),
		)
		maple.snapshot = JSON.stringify({ revision: 2, target: null })
		await vi.waitFor(async () => expect(await request()).toBe("[]"))
		expect(reports).toBeGreaterThan(0)
	} finally {
		worker.kill("SIGKILL")
	}
}, 20_000)
