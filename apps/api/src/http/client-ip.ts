import { Array as Arr, Option, String as Str } from "effect"
import type { HttpServerRequest } from "effect/http"

/**
 * Derive a rate-limit client key from request headers without trusting client-spoofed values.
 *
 * - Behind Cloudflare, the edge overwrites both `cf-ray` and `cf-connecting-ip`; only trust
 *   `cf-connecting-ip` when `cf-ray` is also present so non-Cloudflare deployments cannot be
 *   bypassed by a client sending arbitrary `CF-Connecting-IP` headers.
 * - Otherwise, take the rightmost non-empty `x-forwarded-for` entry (the hop appended by the
 *   immediate reverse proxy) rather than the client-controlled leftmost entry.
 */
export const clientIpFromHeaders = (headers: Readonly<Record<string, string | undefined>>): string => {
	const cfRay = headers["cf-ray"]
	const cfIp = headers["cf-connecting-ip"]
	if (cfRay !== undefined && Str.trim(cfRay).length > 0 && cfIp !== undefined) {
		const trimmed = Str.trim(cfIp)
		if (trimmed.length > 0) return trimmed
	}
	const forwarded = headers["x-forwarded-for"]
	if (forwarded !== undefined) {
		const hops = Arr.filter(Arr.map(Str.split(",")(forwarded), Str.trim), (hop) => hop.length > 0)
		const rightmost = hops[hops.length - 1]
		if (rightmost !== undefined) return rightmost
	}
	return "unknown"
}

const isCloudflareWorkerRequest = (source: unknown): boolean =>
	typeof source === "object" &&
	source !== null &&
	"cf" in source &&
	typeof (source as { readonly cf?: unknown }).cf === "object" &&
	(source as { readonly cf?: unknown }).cf !== null

/**
 * Derive a rate-limit client key from an incoming `HttpServerRequest`.
 *
 * When a direct socket peer address (`request.remoteAddress`) is available and the request did not
 * arrive through Cloudflare Workers (`request.source.cf`), prefer the transport peer address so a
 * direct client (for example on a self-hosted HTTP listener) cannot spoof `cf-ray` /
 * `cf-connecting-ip` or `x-forwarded-for` to bypass per-client rate limits.
 */
export const clientIpFromRequest = (request: HttpServerRequest.HttpServerRequest): string => {
	if (!isCloudflareWorkerRequest(request.source) && Option.isSome(request.remoteAddress)) {
		const peer = Str.trim(request.remoteAddress.value)
		if (peer.length > 0) return peer
	}
	return clientIpFromHeaders(request.headers)
}
