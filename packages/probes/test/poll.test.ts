import { once } from "node:events"
import { createServer } from "node:http"
import { expect, it } from "vitest"
import { installProbes, poll } from "../src/index.ts"

const source = { service: "checkout", environment: "test", apiKey: "test-only" }

it("rejects cleartext requests outside loopback before sending a credential", async () => {
	const probes = installProbes([])
	const updates = poll(probes, { ...source, apiUrl: "http://maple.invalid" }, AbortSignal.timeout(1000))
	await expect(updates.next()).rejects.toThrow("HTTPS")
	probes.close()
})

it("refuses other scopes and redirects without advancing the accepted revision", async () => {
	const probes = installProbes([])
	let step = 0
	const server = createServer((_request, response) => {
		step++
		if (step === 1) return response.writeHead(403).end()
		if (step === 2) return response.writeHead(302, { location: "/forwarded" }).end()
		return response.end(
			JSON.stringify({
				service: step === 3 ? "other" : "checkout",
				environment: step === 4 ? "prod" : "test",
				snapshot: { revision: 1, target: null },
			}),
		)
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	try {
		const address = server.address()
		if (address === null || typeof address === "string") throw new Error("Expected loopback port")
		const updates = poll(
			probes,
			{ ...source, apiUrl: `http://127.0.0.1:${address.port}` },
			AbortSignal.timeout(5000),
			1,
		)
		for (const expected of ["forbidden", "offline", "invalid", "invalid", "stopped"]) {
			expect((await updates.next()).value).toBe(expected)
		}
		await updates.return(undefined)
	} finally {
		probes.close()
		server.close()
	}
})

it("reports only names and binding state, suppresses repeats and still applies stops after a report failure", async () => {
	const probes = installProbes([
		{
			id: "checkout.pay",
			module: new URL("./private.ts", import.meta.url),
			name: "charge",
			parameters: ["this", "email", "ssnNumber", "provider", "accessToken", "ssnLast4"],
		},
		{
			id: "checkout.login",
			module: new URL("./private.ts", import.meta.url),
			name: "login",
			parameters: ["password"],
		},
	])
	let revision = 1
	const reports: unknown[] = []
	const server = createServer((req, res) => {
		if (req.method === "POST") {
			expect(req.url).toBe("/v2/probe_reports")
			expect(req.headers.authorization).toBe("Bearer test-only")
			let body = ""
			req.setEncoding("utf8")
			req.on("data", (chunk: string) => {
				body += chunk
			})
			req.on("end", () => {
				reports.push(JSON.parse(body))
				res.writeHead(revision === 1 ? 403 : 503).end()
			})
			return
		}
		return res.end(
			JSON.stringify({
				service: source.service,
				environment: source.environment,
				snapshot:
					revision === 1
						? {
								revision,
								target: "checkout.pay",
								parameter: "provider",
								max_events: 1,
								expires_at_ms: Date.now() + 10000,
							}
						: { revision, target: null },
			}),
		)
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	try {
		const address = server.address()
		if (address === null || typeof address === "string") throw new Error("Expected loopback port")
		const updates = poll(
			probes,
			{ ...source, reportTargets: true, apiUrl: `http://127.0.0.1:${address.port}` },
			AbortSignal.timeout(5000),
			1,
		)
		expect((await updates.next()).value).toBe("pending")
		expect((await updates.next()).value).toBe("report-forbidden")
		expect((await updates.next()).value).toBe("stale")
		revision = 2
		expect((await updates.next()).value).toBe("stopped")
		expect((await updates.next()).value).toBe("report-rejected")
		await updates.return(undefined)
		const report = {
			service: "checkout",
			environment: "test",
			instance: expect.any(String),
			targets: [{ target: "checkout.pay", parameters: ["provider"], bound: false }],
		}
		expect(reports).toEqual([
			{ ...report, revision: 1 },
			{ ...report, revision: 2 },
		])
		expect(reports[1]).toEqual({ ...(reports[0] as object), revision: 2 })
	} finally {
		probes.close()
		server.close()
	}
})

it("surfaces report transport failures separately from configuration polling", async () => {
	const probes = installProbes([])
	const server = createServer((request, response) => {
		if (request.method === "POST") return request.socket.destroy()
		return response.end(
			JSON.stringify({
				service: source.service,
				environment: source.environment,
				snapshot: { revision: 1, target: null },
			}),
		)
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	try {
		const address = server.address()
		if (address === null || typeof address === "string") throw new Error("Expected loopback port")
		const updates = poll(
			probes,
			{ ...source, reportTargets: true, apiUrl: `http://127.0.0.1:${address.port}` },
			AbortSignal.timeout(5000),
			1,
		)
		expect((await updates.next()).value).toBe("stopped")
		expect((await updates.next()).value).toBe("report-offline")
		expect((await updates.next()).value).toBe("stale")
		await updates.return(undefined)
	} finally {
		probes.close()
		server.close()
	}
})
