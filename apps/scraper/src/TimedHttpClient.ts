import * as http from "node:http"
import * as https from "node:https"
import { pipeline, Readable, type Transform } from "node:stream"
import * as tls from "node:tls"
import * as zlib from "node:zlib"
import {
	Number as Num,
	DateTime,
	Effect,
	type Layer,
	Option,
	Predicate,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpClient, HttpClientError, type HttpClientRequest, HttpClientResponse } from "effect/http"
import { DialServerName } from "@maple/safe-fetch"
import type { UptimeCertificate } from "@maple/domain/uptime"
import { recordCertificate, recordPhases } from "./UptimePhases"

/** Statuses a web `Response` must be built without a body. */
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304])

/** What fetch offered and decoded for us; a configured `Accept-Encoding` replaces it. */
const ACCEPT_ENCODING = "gzip, deflate, br"

const DECODERS = new Map<string, () => Transform>([
	["gzip", () => zlib.createGunzip()],
	["x-gzip", () => zlib.createGunzip()],
	["deflate", () => zlib.createInflate()],
	["br", () => zlib.createBrotliDecompress()],
])

/** The body as the assertions should read it: decoded, like fetch did, when its encoding is one we know. */
const decodedBody = (response: http.IncomingMessage): Readable => {
	const decoder = DECODERS.get(Str.toLowerCase(Str.trim(response.headers["content-encoding"] ?? "")))?.()
	if (decoder === undefined) return response
	// Destroys both ends on a corrupt body or an early cancel; the error reaches the reader.
	pipeline(response, decoder, () => undefined)
	return decoder
}

const transportError = (request: HttpClientRequest.HttpClientRequest, cause: unknown, description?: string) =>
	new HttpClientError.HttpClientError({
		reason: new HttpClientError.TransportError({
			request,
			cause,
			...Option.match(Option.fromUndefinedOr(description), {
				onNone: () => undefined,
				onSome: (description) => ({ description }),
			}),
		}),
	})

/** The probe only sends text or no body; anything else is refused rather than half-sent. */
const bodyOf = (
	request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<Uint8Array | string | undefined, HttpClientError.HttpClientError> => {
	const { body } = request
	switch (body._tag) {
		case "Empty":
			return Effect.undefined
		case "Uint8Array":
			return Effect.succeed(body.body)
		case "Raw":
			return Predicate.isString(body.body) || body.body instanceof Uint8Array
				? Effect.succeed(body.body)
				: Effect.fail(transportError(request, undefined, "unsupported request body"))
		default:
			return Effect.fail(transportError(request, undefined, `unsupported ${body._tag} request body`))
	}
}

const webHeaders = (source: http.IncomingHttpHeaders): Headers =>
	new Headers(
		Arr.flatMap(Rec.toEntries(source), ([name, value]): Array<[string, string]> =>
			value === undefined ? [] : Arr.map(Arr.isArray(value) ? value : [value], (v) => [name, v]),
		),
	)

interface HopPhases {
	readonly connectMs?: number
	readonly tlsMs?: number
	readonly ttfbMs?: number
}

interface Answer {
	readonly response: http.IncomingMessage
	readonly phases: HopPhases
	/** None without a completed TLS handshake (plain http://). */
	readonly certificate: Option.Option<UptimeCertificate | null>
}

/** The leaf certificate of a completed handshake; null when the runtime gives no readable expiry. */
export const peerCertificate = (socket: tls.TLSSocket): UptimeCertificate | null => {
	const leaf = socket.getPeerCertificate()
	// `valid_to` is OpenSSL's `Dec 25 22:56:35 2026 GMT`, zoned, so no host timezone leaks in.
	const name = (field: unknown): string => (typeof field === "string" ? field : "")
	return Option.getOrNull(
		Option.map(DateTime.make(leaf.valid_to), (expires) => ({
			expiresAt: DateTime.toEpochMillis(expires),
			subject: name(leaf.subject?.CN),
			issuer: name(leaf.issuer?.CN),
		})),
	)
}

/** One request on a fresh connection, timing connect, TLS and the wait for the headers off its socket. */
const exchange = (
	request: HttpClientRequest.HttpClientRequest,
	url: URL,
	signal: AbortSignal,
	body: Uint8Array | string | undefined,
	serverName: string | null,
) =>
	Effect.callback<Answer, HttpClientError.HttpClientError>((resume) => {
		const startedAt = performance.now()
		// Socket events land in callbacks, so their times are kept here until the headers arrive.
		const marks = new Map<"connect" | "tls", number>()
		// Set once a handshake completes: the leaf's certificate, or null when its expiry is unreadable.
		let certificate: Option.Option<UptimeCertificate | null> = Option.none()
		const options: https.RequestOptions = {
			method: request.method,
			headers: { "accept-encoding": ACCEPT_ENCODING, ...request.headers },
			// No pooling: every check measures, and dials, a connection of its own.
			agent: false,
			signal,
			...(serverName === null ? undefined : { servername: serverName }),
		}
		const outgoing = url.protocol === "https:" ? https.request(url, options) : http.request(url, options)
		outgoing.once("socket", (socket) => {
			socket.once("connect", () => marks.set("connect", performance.now()))
			socket.once("secureConnect", () => {
				marks.set("tls", performance.now())
				if (socket instanceof tls.TLSSocket) certificate = Option.some(peerCertificate(socket))
			})
		})
		const connected = (): HopPhases => {
			const connectAt = marks.get("connect")
			const tlsAt = marks.get("tls")
			return {
				...Option.match(Option.fromUndefinedOr(connectAt), {
					onNone: () => undefined,
					onSome: (connectAt) => ({ connectMs: Num.subtract(connectAt, startedAt) }),
				}),
				...(connectAt === undefined || tlsAt === undefined
					? undefined
					: { tlsMs: Num.subtract(tlsAt, connectAt) }),
			}
		}
		// A handshake that completed is a certificate read, whatever the request does next.
		const presented = Effect.suspend(() =>
			Option.match(certificate, { onNone: () => Effect.void, onSome: recordCertificate }),
		)
		// Kept for the request's life: an abort after the headers still emits here. A failed hop
		// still reports what it got through (a connect before a refused handshake, a TLS certificate
		// before a reset).
		outgoing.on("error", (cause) =>
			resume(
				Effect.andThen(
					Effect.andThen(recordPhases(connected()), presented),
					Effect.fail(transportError(request, cause)),
				),
			),
		)
		outgoing.once("response", (response) => {
			const ready = marks.get("tls") ?? marks.get("connect") ?? startedAt
			resume(
				Effect.succeed({
					response,
					phases: { ...connected(), ttfbMs: Num.subtract(performance.now(), ready) },
					certificate,
				}),
			)
		})
		outgoing.end(body)
		// Interrupted (the check's timeout) before the headers: keep the certificate it got.
		return Effect.andThen(
			presented,
			Effect.sync(() => outgoing.destroy()),
		)
	})

const toWeb = (request: HttpClientRequest.HttpClientRequest, response: http.IncomingMessage) =>
	Effect.try({
		try: () => {
			const status = response.statusCode ?? 0
			const bodyless = request.method === "HEAD" || NULL_BODY_STATUSES.has(status)
			// A body-less answer is drained; a late socket error on it has nobody to tell.
			if (bodyless) response.on("error", () => undefined).resume()
			const body = bodyless ? null : decodedBody(response)
			const headers = webHeaders(response.headers)
			// A decoded body no longer matches the length or encoding the server declared.
			if (body !== null && body !== response) {
				headers.delete("content-encoding")
				headers.delete("content-length")
			}
			return HttpClientResponse.fromWeb(
				request,
				new Response(body === null ? null : Readable.toWeb(body), {
					status,
					...Option.match(Option.fromUndefinedOr(response.statusMessage), {
						onNone: () => undefined,
						onSome: (statusMessage) => ({ statusText: statusMessage }),
					}),
					headers,
				}),
			)
		},
		catch: (cause) => transportError(request, cause),
	})

/**
 * An `HttpClient` over node:http and node:https that reports each request's connect, TLS and
 * time-to-headers to the current `PhaseRecorder`. Bun fires the socket events these come from;
 * its fetch does not expose them. A guarded hop's pinned TLS name comes from `DialServerName`.
 */
export const timedHttpClient: HttpClient.HttpClient = HttpClient.make((request, url, signal, fiber) =>
	Effect.gen(function* () {
		const body = yield* bodyOf(request)
		const { response, phases, certificate } = yield* exchange(
			request,
			url,
			signal,
			body,
			fiber.getRef(DialServerName),
		)
		yield* recordPhases(phases)
		if (Option.isSome(certificate)) yield* recordCertificate(certificate.value)
		return yield* toWeb(request, response)
	}),
)

export const layer: Layer.Layer<HttpClient.HttpClient> = HttpClient.layerMergedContext(
	Effect.succeed(timedHttpClient),
)
