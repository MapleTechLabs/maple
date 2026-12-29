import { once } from "node:events"
import { createServer } from "node:http"
import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks"
import { isTracingSuppressed } from "@opentelemetry/core"
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace"
import { expect, it, vi } from "vitest"
import { installProbes, poll } from "../src/index.ts"
import { pollFailureReason } from "../src/poll.ts"

const policy = { allowValue: () => false }
const source = { service: "checkout", environment: "test", apiKey: "test-only" }

it("keeps unexpected exceptions out of the polling diagnostic", () => {
	expect(pollFailureReason(new Error("private URL or credential"))).toBe("Unexpected polling error")
})

it("rejects cleartext requests outside loopback before sending a credential", async () => {
	const probes = installProbes([], policy)
	const updates = poll(probes, { ...source, apiUrl: "http://maple.invalid" }, AbortSignal.timeout(1000))
	await expect(updates.next()).rejects.toThrow("HTTPS")
	probes.close()
})

it("refuses other scopes and redirects without advancing the accepted revision", async () => {
	const probes = installProbes([], policy)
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
	const probes = installProbes(
		[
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
		],
		policy,
	)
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
	const probes = installProbes([], policy)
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

it("ends failed requests without inheriting application context or exporting private input", async () => {
	const probes = installProbes([], policy)
	const exporter = new InMemorySpanExporter()
	const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] })
	context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
	trace.setGlobalTracerProvider(provider)
	const parent = provider.getTracer("app").startSpan("checkout")
	const config = { ...source, reportTargets: true, apiUrl: "https://api.example.test" }
	const suppressed: boolean[] = []
	let calls = 0
	vi.stubGlobal("fetch", async () => {
		suppressed.push(isTracingSuppressed(context.active()))
		switch (++calls) {
			case 1:
				return Response.json({
					service: source.service,
					environment: source.environment,
					snapshot: { revision: 1, target: null },
				})
			case 2:
				return new Response("private report failure", { status: 403 })
			case 3:
				return new Response("invalid JSON")
			default:
				throw new Error("private connection failure")
		}
	})
	try {
		const signal = AbortSignal.timeout(5000)
		await context.with(trace.setSpan(context.active(), parent), async () => {
			const updates = poll(probes, config, signal, 1)
			for (const expected of ["stopped", "report-forbidden", "offline", "offline"])
				expect((await updates.next()).value).toBe(expected)
			await updates.return(undefined)
			const quiet = poll(probes, { ...config, traceRequests: false }, signal)
			expect((await quiet.next()).value).toBe("offline")
			await quiet.return(undefined)
			expect(trace.getActiveSpan()).toBe(parent)
		})
		await provider.forceFlush()
		expect(suppressed).toEqual([true, true, true, true, true])
		const spans = exporter.getFinishedSpans()
		expect(
			spans.map(({ name, status, attributes }) => [
				name,
				status.code,
				attributes["http.response.status_code"],
			]),
		).toEqual([
			["GET /v2/probes/config", SpanStatusCode.UNSET, 200],
			["POST /v2/probe_reports", SpanStatusCode.ERROR, 403],
			["GET /v2/probes/config", SpanStatusCode.ERROR, 200],
			["GET /v2/probes/config", SpanStatusCode.ERROR, undefined],
		])
		for (const span of spans) {
			expect(span.kind).toBe(SpanKind.CLIENT)
			expect(span.parentSpanContext).toBeUndefined()
			expect(span.attributes["server.address"]).toBe("api.example.test")
			expect(span.events).toEqual([])
			expect(JSON.stringify([span.name, span.attributes, span.status])).not.toMatch(
				/test-only|checkout|private|environment/,
			)
		}
	} finally {
		vi.unstubAllGlobals()
		probes.close()
		parent.end()
		trace.disable()
		context.disable()
		await provider.shutdown()
	}
})

it("still applies a stop if the application tracer throws", async () => {
	const probes = installProbes([], policy)
	const tracer = vi.spyOn(trace, "getTracer").mockImplementation(() => {
		throw new Error("tracer unavailable")
	})
	const fetch = vi.fn(async () =>
		Response.json({
			service: source.service,
			environment: source.environment,
			snapshot: { revision: 1, target: null },
		}),
	)
	vi.stubGlobal("fetch", fetch)
	try {
		const updates = poll(
			probes,
			{ ...source, apiUrl: "https://api.example.test" },
			AbortSignal.timeout(5000),
		)
		expect((await updates.next()).value).toBe("stopped")
		await updates.return(undefined)
		expect(fetch).toHaveBeenCalledTimes(1)
	} finally {
		tracer.mockRestore()
		vi.unstubAllGlobals()
		probes.close()
	}
})

it("continues discovery without acknowledging an expired activation", async () => {
	const probes = installProbes(
		[
			{
				id: "charge",
				module: new URL("./private.ts", import.meta.url),
				name: "charge",
				parameters: ["provider"],
			},
		],
		policy,
	)
	const expired = {
		revision: 1,
		target: "charge",
		parameter: "provider",
		max_events: 1,
		expires_at_ms: Date.now() - 1,
	}
	const snapshots = [{ revision: 0, target: null }, expired, expired, { revision: 2, target: null }]
	const reports: number[] = []
	const clock = vi.spyOn(performance, "now").mockReturnValue(0)
	vi.stubGlobal("fetch", async (_url: URL, init: RequestInit) => {
		if (init.method === "POST") {
			if (typeof init.body !== "string") throw new Error("Expected JSON report")
			reports.push(JSON.parse(init.body).revision)
			return Response.json({})
		}
		return Response.json({
			service: source.service,
			environment: source.environment,
			snapshot: snapshots.shift(),
		})
	})
	try {
		const updates = poll(
			probes,
			{ ...source, reportTargets: true, apiUrl: "https://api.example.test" },
			AbortSignal.timeout(5000),
			1,
		)
		expect((await updates.next()).value).toBe("stopped")
		expect((await updates.next()).value).toBe("invalid")
		clock.mockReturnValue(61000)
		expect((await updates.next()).value).toBe("stale")
		expect((await updates.next()).value).toBe("stopped")
		expect(reports).toEqual([0, 0, 2])
		await updates.return(undefined)
	} finally {
		clock.mockRestore()
		vi.unstubAllGlobals()
		probes.close()
	}
})

async function answers(responses: readonly (() => Response)[]) {
	const apply = vi.fn((_input: unknown) => "active" as const)
	const disarm = vi.fn()
	const probes = { apply, disarm, manifest: () => ({ revision: undefined, targets: [] }) }
	const queue = [...responses]
	const mock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
		const next = queue.shift()
		if (!next) throw new Error("Unexpected request")
		return next()
	})
	try {
		const updates = poll(probes, { ...source, apiUrl: "http://localhost" }, AbortSignal.timeout(5000), 1)
		const statuses: unknown[] = []
		for (const _ of responses) statuses.push((await updates.next()).value)
		await updates.return(undefined)
		return { statuses, applied: apply.mock.calls.length, disarmed: disarm.mock.calls.length }
	} finally {
		mock.mockRestore()
	}
}

it("ends a capture when the key is refused, and not during an outage", async () => {
	const status = (code: number) => () => new Response(null, { status: code })
	expect(await answers([status(500), status(429)])).toEqual({
		statuses: ["offline", "offline"],
		applied: 0,
		disarmed: 0,
	})
	expect(await answers([status(401), status(403)])).toMatchObject({ disarmed: 2 })
})

it("stops reading a configuration that is too large", async () => {
	let sent = 0
	const endless = () =>
		new Response(
			new ReadableStream({
				pull(controller) {
					sent++
					controller.enqueue(new Uint8Array(4096).fill(32))
				},
			}),
		)
	expect(await answers([endless])).toMatchObject({ statuses: ["offline"], applied: 0 })
	expect(sent).toBeLessThan(10)
})
