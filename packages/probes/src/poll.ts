import { randomUUID } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import type { installProbes } from "./index.ts"

export interface ProbeSource {
	/** Regional Maple API origin, or a loopback URL for local development. */
	readonly apiUrl: string
	/** A server-side Maple API key with probes:read. */
	readonly apiKey: string
	/** Also send the local allowlist and binding state. Requires probe_reports~SERVICE~ENVIRONMENT:write. */
	readonly reportTargets?: boolean
	readonly service: string
	readonly environment: string
}

function endpoint(source: ProbeSource) {
	const url = new URL("/v2/probes/config", source.apiUrl)
	if (
		url.protocol !== "https:" &&
		!(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
	)
		throw new Error("Probe polling requires HTTPS outside loopback")
	if (!source.apiKey.trim() || !source.service.trim() || !source.environment.trim())
		throw new Error("Expected an API key, service and environment")
	url.searchParams.set("service", source.service)
	url.searchParams.set("environment", source.environment)
	return url
}

// BOUNDARY: JSON from the Maple API. Reject a response for another service before
// considering its revision. The runtime validates all scalar fields and limits.
function applyResponse(probes: ReturnType<typeof installProbes>, source: ProbeSource, body: unknown) {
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

type ReportFailure = "report-forbidden" | "report-rejected" | "report-offline"

// Only names and loader state leave the process here. The application owns the OTLP exporter.
function reporter(url: URL, source: ProbeSource, signal: AbortSignal) {
	const instance = randomUUID()
	const endpoint = new URL("/v2/probe_reports", url)
	let previous: string | undefined
	let retryAt = 0
	return async (probes: ReturnType<typeof installProbes>): Promise<ReportFailure | undefined> => {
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
			const response = await fetch(endpoint, {
				method: "POST",
				headers: { authorization: `Bearer ${source.apiKey}`, "content-type": "application/json" },
				body,
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
			})
			await response.body?.cancel()
			if (response.status === 401 || response.status === 403) return "report-forbidden"
			if (!response.ok) return "report-rejected"
			retryAt = performance.now() + 60_000
			return undefined
		} catch {
			return "report-offline"
		}
	}
}

export async function* poll(
	probes: ReturnType<typeof installProbes>,
	source: ProbeSource,
	signal: AbortSignal,
	intervalMs = 5000,
) {
	const url = endpoint(source)
	const report = source.reportTargets ? reporter(url, source, signal) : undefined
	while (!signal.aborted) {
		try {
			const response = await fetch(url, {
				headers: { authorization: `Bearer ${source.apiKey}` },
				cache: "no-store",
				redirect: "error",
				signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]),
			})
			if (response.ok) {
				const body: unknown = await response.json()
				if (signal.aborted) return
				const status = applyResponse(probes, source, body)
				const failure = report && status !== "invalid" ? await report(probes) : undefined
				if (signal.aborted) return
				yield status
				// Discovery is best effort. Keep the local result visible even if reporting failed.
				if (failure && !signal.aborted) yield failure
			} else {
				await response.body?.cancel()
				yield response.status === 401 || response.status === 403 ? "forbidden" : "offline"
			}
		} catch {
			// Network loss and invalid JSON leave the local expiration deadline intact.
			if (signal.aborted) return
			yield "offline"
		}
		if (!signal.aborted) await sleep(intervalMs, undefined, { signal }).catch(() => undefined)
	}
}
