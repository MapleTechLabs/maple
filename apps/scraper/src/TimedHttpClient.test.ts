import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib"
import { assert, describe, it } from "@effect/vitest"
import { Deferred, Duration, Effect, Result, String as Str } from "effect"
import { Headers } from "effect/http"

import { timedHttpClient } from "./TimedHttpClient"
import { describeTransportFailure, errorCodeOf } from "./UptimeProbe"

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void

/** A loopback HTTP server for the scope, on an ephemeral port. */
const serve = (handler: Handler) =>
	Effect.acquireRelease(
		Effect.callback<Server>((resume) => {
			const server = createServer((request, response) => {
				const chunks: Array<Buffer> = []
				request.on("data", (chunk: Buffer) => chunks.push(chunk))
				request.on("end", () => handler(request, Buffer.concat(chunks).toString(), response))
			})
			server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
		}),
		(server) =>
			Effect.callback<void>((resume) => {
				server.closeAllConnections()
				server.close(() => resume(Effect.void))
			}),
	)

const urlOf = (server: Server, path = "/"): string => {
	const address = server.address()
	return `http://127.0.0.1:${address !== null && typeof address === "object" ? address.port : 0}${path}`
}

describe("timedHttpClient", () => {
	it.live("asks for compressed bodies like fetch did and hands assertions the decoded text", () =>
		Effect.gen(function* () {
			const encoders = new Map([
				["gzip", gzipSync],
				["deflate", deflateSync],
				["br", brotliCompressSync],
			])
			const server = yield* serve((request, _, response) => {
				const encoding = request.url === undefined ? "" : Str.slice(1)(request.url)
				const encode = encoders.get(encoding)
				const body = Buffer.from(
					`{"status":"healthy","asked":"${request.headers["accept-encoding"]}"}`,
				)
				response
					.writeHead(200, encode === undefined ? {} : { "content-encoding": encoding })
					.end(encode === undefined ? body : encode(body))
			})
			const read = (path: string) =>
				timedHttpClient.get(urlOf(server, path)).pipe(
					Effect.flatMap((response) =>
						Effect.map(response.text, (text) => ({
							text,
							stillEncoded: Headers.has(response.headers, "content-encoding"),
						})),
					),
					Effect.scoped,
				)
			const decoded = yield* Effect.forEach(["/gzip", "/deflate", "/br"], read)
			const expected = { text: '{"status":"healthy","asked":"gzip, deflate, br"}', stillEncoded: false }
			assert.deepStrictEqual(decoded, [expected, expected, expected])
		}),
	)

	it.live("a refused connection keeps the system error code the probe's sentences key on", () =>
		Effect.gen(function* () {
			const port = yield* serve(() => undefined).pipe(
				Effect.map((server) => urlOf(server)),
				Effect.scoped,
			)
			const result = yield* timedHttpClient.get(port).pipe(Effect.scoped, Effect.result)
			assert.isTrue(Result.isFailure(result))
			if (Result.isFailure(result)) {
				const failure = describeTransportFailure(
					"127.0.0.1:1",
					errorCodeOf(result.failure.reason.cause),
					"unknown",
				)
				assert.strictEqual(failure.errorType, "connection_refused")
			}
		}),
	)

	it.live("an interrupted request closes its connection", () =>
		Effect.gen(function* () {
			const closed = yield* Deferred.make<void>()
			const server = yield* serve((request) => {
				request.socket.on("close", () => Deferred.doneUnsafe(closed, Effect.void))
			})
			const result = yield* timedHttpClient
				.get(urlOf(server))
				.pipe(Effect.scoped, Effect.timeout(Duration.millis(50)), Effect.result)
			assert.isTrue(Result.isFailure(result))
			// The server sees the socket close; a leaked connection would hit this timeout instead.
			yield* Deferred.await(closed).pipe(Effect.timeout(Duration.seconds(2)))
		}),
	)
})
