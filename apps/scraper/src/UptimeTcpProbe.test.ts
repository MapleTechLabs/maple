import { createServer, type Server } from "node:net"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Schema, Array as Arr } from "effect"

import { UptimeTcpConfig } from "@maple/domain/uptime"
import { HostResolver } from "@maple/safe-fetch/dns"
import { fixedResolver } from "./testing/uptime"
import type { UptimeFailureType } from "./UptimeProbe"
import { dialTcp, type DialTcp, TcpDialer, UptimeTcpProbe } from "./UptimeTcpProbe"

const decodeConfig = Schema.decodeUnknownSync(UptimeTcpConfig)
const tcpConfig = (host: string, port: number, timeoutMs = 5_000) =>
	decodeConfig({ _tag: "tcp", host, port, timeoutMs })

const portOf = (server: Server): number => {
	const address = server.address()
	return address !== null && typeof address === "object" ? address.port : 0
}

/** A loopback listener for the scope, on an ephemeral port. */
const listener = Effect.acquireRelease(
	Effect.callback<Server>((resume) => {
		const server = createServer((socket) => socket.destroy())
		server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)))
	}),
	(server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void))),
)

/** A port nothing listens on: bound, then released. */
const closedPort = Effect.scoped(Effect.map(listener, portOf))

const DNS = new Map([
	["db.example.com", ["93.184.216.34"]],
	["internal.example.com", ["93.184.216.34", "10.0.0.5"]],
])

const probeLayer = (dial: DialTcp) =>
	UptimeTcpProbe.layer.pipe(
		Layer.provide(Layer.succeed(HostResolver, fixedResolver(DNS))),
		Layer.provide(Layer.succeed(TcpDialer, dial)),
	)

const recordingDialer =
	(dialled: Array<string>, result: Effect.Effect<void> = Effect.void): DialTcp =>
	(address, port) =>
		Effect.suspend(() => {
			dialled.push(`${address}:${port}`)
			return result
		})

const probe = (config: ReturnType<typeof tcpConfig>) =>
	Effect.gen(function* () {
		const tcp = yield* UptimeTcpProbe
		return yield* tcp.probe(config)
	})

describe("UptimeTcpProbe", () => {
	it.live("a probe through the real dialer reports a refused port as one sentence", () =>
		Effect.gen(function* () {
			const port = yield* closedPort
			// The guard passes the public answer; the test dialer then forwards to a closed loopback port.
			const forward: DialTcp = () => dialTcp("127.0.0.1", port)
			const outcome = yield* probe(tcpConfig("db.example.com", 5432)).pipe(
				Effect.provide(probeLayer(forward)),
			)
			assert.deepStrictEqual(
				{ ok: outcome.ok, error: outcome.error, type: outcome.errorType },
				{ ok: false, error: "Connection refused by db.example.com:5432", type: "connection_refused" },
			)
		}),
	)

	it.effect("refuses private literals, blocked names and private answers without dialling", () =>
		Effect.gen(function* () {
			const dialled: Array<string> = []
			const layer = probeLayer(recordingDialer(dialled))
			const outcomes = yield* Effect.forEach(
				[
					"127.0.0.1",
					"10.1.2.3",
					"::1",
					"localhost",
					"metadata.google.internal",
					"internal.example.com",
				],
				(host) => probe(tcpConfig(host, 22)).pipe(Effect.provide(layer)),
			)
			assert.deepStrictEqual(
				Arr.map(outcomes, (outcome) => outcome.errorType),
				Array.from({ length: 6 }, (): UptimeFailureType => "ssrf_refused"),
			)
			assert.include(outcomes[5]?.error ?? "", "internal.example.com resolves to a loopback")
			assert.lengthOf(dialled, 0)
		}),
	)

	it.effect("treats a bracketed IPv6 host as an address: public is dialled, private refused", () =>
		Effect.gen(function* () {
			const dialled: Array<string> = []
			const layer = probeLayer(recordingDialer(dialled))
			const publicV6 = yield* probe(tcpConfig("[2606:4700::6810:84e5]", 443)).pipe(
				Effect.provide(layer),
			)
			assert.isTrue(publicV6.ok)
			assert.deepStrictEqual(dialled, ["2606:4700::6810:84e5:443"])
			const privateV6 = yield* probe(tcpConfig("[fd12:3456:789a::1]", 443)).pipe(Effect.provide(layer))
			assert.strictEqual(privateV6.errorType, "ssrf_refused")
			assert.lengthOf(dialled, 1)
		}),
	)
})
