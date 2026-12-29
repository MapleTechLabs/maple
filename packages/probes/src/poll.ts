import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { context, createContextKey, ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api"
import type { controller } from "./runtime.ts"

/** What polling needs of an installation, loaded or bundled. */
export type Pollable = Pick<ReturnType<typeof controller>, "apply" | "disarm" | "manifest">

export interface ProbeSource {
	/** Regional Maple API origin, or a loopback URL for local development. */
	readonly apiUrl: string
	/** A server-side Maple API key with probes:read. */
	readonly apiKey: string
	/** Also send the local allowlist and binding state. Requires probe_reports~SERVICE~ENVIRONMENT:write. */
	readonly reportTargets?: boolean
	/** Emit standalone OpenTelemetry client spans for SDK requests. Defaults to true. */
	readonly traceRequests?: boolean
	readonly service: string
	readonly environment: string
}

const configurationErrors = {
	url: "Invalid probe API URL",
	https: "Probe polling requires HTTPS outside loopback",
	apiKey: "Missing probe API key",
	service: "Missing probe service",
	environment: "Missing probe environment",
}

/** Only log static diagnostics. Platform errors can include the supplied credentials. */
export function pollFailureReason(error: unknown) {
	const message = error instanceof Error ? error.message : undefined
	return (
		Object.values(configurationErrors).find((reason) => reason === message) ?? "Unexpected polling error"
	)
}

function endpoint(source: ProbeSource) {
	const url = URL.parse("/v2/probes/config", source.apiUrl)
	if (!url) throw new Error(configurationErrors.url)
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
	)
		throw new Error(configurationErrors.https)
	if (!source.apiKey.trim()) throw new Error(configurationErrors.apiKey)
	if (!source.service.trim()) throw new Error(configurationErrors.service)
	if (!source.environment.trim()) throw new Error(configurationErrors.environment)
	url.searchParams.set("service", source.service)
	url.searchParams.set("environment", source.environment)
	return url
}

// BOUNDARY: JSON from the Maple API. Reject a response for another service before
// considering its revision. The runtime validates all scalar fields and limits.
function applyResponse(probes: Pollable, source: ProbeSource, body: unknown) {
	if (
		!body ||
		typeof body !== "object" ||
		!("service" in body) ||
		body.service !== source.service ||
		!("environment" in body) ||
		body.environment !== source.environment ||
		!("snapshot" in body)
	)
		return "invalid"
	const snapshot = body.snapshot
	if (!snapshot || typeof snapshot !== "object" || !("target" in snapshot)) return "invalid"
	if (snapshot.target === null) return probes.apply(snapshot)
	if (!("expires_at_ms" in snapshot) || !("max_events" in snapshot)) return "invalid"
	return probes.apply({ ...snapshot, expiresAt: snapshot.expires_at_ms, maxEvents: snapshot.max_events })
}

// A background request must not inherit application trace context or baggage.
// Suppress auto-instrumentation of fetch so it cannot add a second, full-URL span.
/** The key `suppressTracing` in `@opentelemetry/core` sets; equal names give the same key. */
const SUPPRESS_TRACING = createContextKey("OpenTelemetry SDK Context Key SUPPRESS_TRACING")
const transportContext = ROOT_CONTEXT.setValue(SUPPRESS_TRACING, true)

// A broken application tracer or span processor must not block a stop or
// turn a successful request into a retry.
function record<T>(write: () => T): T | undefined {
	try {
		return write()
	} catch {
		return undefined
	}
}

async function request(url: URL, source: ProbeSource, signal: AbortSignal, report?: string) {
	const method = report === undefined ? "GET" : "POST"
	const span =
		source.traceRequests === false
			? undefined
			: record(() =>
					trace.getTracer("maple-probes").startSpan(
						`${method} ${url.pathname}`,
						{
							kind: SpanKind.CLIENT,
							attributes: { "server.address": url.hostname, "http.request.method": method },
						},
						ROOT_CONTEXT,
					),
				)
	let status: number | undefined
	let completed = false
	try {
		const response = await context.with(transportContext, () =>
			fetch(url, {
				method,
				headers: {
					authorization: `Bearer ${source.apiKey}`,
					...(report === undefined ? undefined : { "content-type": "application/json" }),
				},
				...(report === undefined ? { cache: "no-store" } : { body: report }),
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
			}),
		)
		status = response.status
		let body: unknown
		if (response.ok && report === undefined) body = JSON.parse(await readConfig(response))
		else await response.body?.cancel()
		completed = true
		return { status, ok: response.ok, body }
	} finally {
		// Record only bounded HTTP metadata, never headers, query strings, bodies or error text.
		if (span) {
			record(() => {
				if (status !== undefined) span.setAttribute("http.response.status_code", status)
			})
			if ((!completed && !signal.aborted) || (status !== undefined && status >= 400))
				record(() => span.setStatus({ code: SpanStatusCode.ERROR }))
			record(() => span.end())
		}
	}
}

// The body arrives decompressed, so a small response can expand to fill memory. A config is under 2 KB.
const MAX_CONFIG_BYTES = 16_384
async function readConfig(response: Response) {
	const chunks: Uint8Array[] = []
	let size = 0
	for await (const chunk of response.body ?? []) {
		size += chunk.byteLength
		if (size > MAX_CONFIG_BYTES) throw new Error("Oversized probe configuration")
		chunks.push(chunk)
	}
	return Buffer.concat(chunks).toString("utf8")
}

type ReportFailure = "report-forbidden" | "report-rejected" | "report-offline"

// Only names and loader state leave the process here. The application owns the OTLP exporter.
function reporter(url: URL, source: ProbeSource, signal: AbortSignal) {
	const instance = randomUUID()
	const endpoint = new URL("/v2/probe_reports", url)
	let previous: string | undefined
	let retryAt = 0
	return async (probes: Pollable): Promise<ReportFailure | undefined> => {
		const manifest = probes.manifest()
		if (manifest.revision === undefined) return
		const body = JSON.stringify({
			service: source.service,
			environment: source.environment,
			instance,
			...manifest,
		})
		if (body === previous && performance.now() < retryAt) return
		previous = body
		retryAt = performance.now() + 15_000
		try {
			const response = await request(endpoint, source, signal, body)
			if (response.status === 401 || response.status === 403) return "report-forbidden"
			if (!response.ok) return "report-rejected"
			retryAt = performance.now() + 60_000
			return undefined
		} catch {
			return "report-offline"
		}
	}
}

export async function* poll(probes: Pollable, source: ProbeSource, signal: AbortSignal, intervalMs = 5000) {
	const url = endpoint(source)
	const report = source.reportTargets ? reporter(url, source, signal) : undefined
	while (!signal.aborted) {
		try {
			const response = await request(url, source, signal)
			if (response.ok) {
				if (signal.aborted) return
				const status = applyResponse(probes, source, response.body)
				const failure = report && status !== "invalid" ? await report(probes) : undefined
				if (signal.aborted) return
				yield status
				// Discovery is best effort. Keep the local result visible even if reporting failed.
				if (failure && !signal.aborted) yield failure
			} else if (response.status === 401 || response.status === 403) {
				// Revoking the key ends a running capture. An outage does not.
				probes.disarm()
				yield "forbidden"
			} else yield "offline"
		} catch {
			// Network loss and invalid JSON leave the local expiration deadline intact.
			if (signal.aborted) return
			yield "offline"
		}
		if (!signal.aborted) await sleep(intervalMs, undefined, { signal }).catch(() => undefined)
	}
}
