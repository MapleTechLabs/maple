import { assert, describe, it } from "@effect/vitest"
import { Duration, Effect, Fiber, Layer, Schema } from "effect"
import { TestClock } from "effect/testing"
import { UptimeDnsConfig } from "@maple/domain/uptime"
import { DnsLookupService, type DnsLookup, DnsQueryError, UptimeDnsProbe } from "./UptimeDnsProbe"

const decodeConfig = Schema.decodeUnknownSync(UptimeDnsConfig)
const dnsConfig = (fields: Record<string, unknown>) =>
	decodeConfig({ _tag: "dns", hostname: "example.com", recordType: "A", timeoutMs: 5_000, ...fields })

const ZONE = new Map<string, ReadonlyArray<string>>([
	["A example.com", ["93.184.216.34", "93.184.216.35"]],
	["MX example.com", ["mx1.example.com", "mx2.example.com"]],
	["TXT example.com", ["v=spf1 include:_spf.example.net ~all"]],
])

const zoneLookup: DnsLookup = (hostname, recordType) => {
	const answers = ZONE.get(`${recordType} ${hostname}`)
	if (answers !== undefined) return Effect.succeed(answers)
	return Effect.fail(
		new DnsQueryError({
			message: `queryA ENOTFOUND ${hostname}`,
			code: hostname === "example.com" ? "ENODATA" : "ENOTFOUND",
		}),
	)
}

const probeWith = (lookup: DnsLookup, config: ReturnType<typeof dnsConfig>) =>
	Effect.gen(function* () {
		const dns = yield* UptimeDnsProbe
		return yield* dns.probe(config)
	}).pipe(Effect.provide(UptimeDnsProbe.layer.pipe(Layer.provide(Layer.succeed(DnsLookupService, lookup)))))

describe("UptimeDnsProbe", () => {
	it.effect("is up when the name resolves, and when any answer matches the expected value", () =>
		Effect.gen(function* () {
			assert.isTrue((yield* probeWith(zoneLookup, dnsConfig({}))).ok)
			assert.isTrue((yield* probeWith(zoneLookup, dnsConfig({ expected: "93.184.216.35" }))).ok)
			// MX compares the exchange, case- and root-dot-insensitive.
			const mx = yield* probeWith(
				zoneLookup,
				dnsConfig({ recordType: "MX", expected: "MX2.example.com." }),
			)
			assert.isTrue(mx.ok)
			const txt = yield* probeWith(
				zoneLookup,
				dnsConfig({ recordType: "TXT", expected: "v=spf1 include:_spf.example.net ~all" }),
			)
			assert.isTrue(txt.ok)
		}),
	)

	it.effect("compares A and AAAA answers as addresses, whatever their spelling", () =>
		Effect.gen(function* () {
			const lookup: DnsLookup = (_, recordType) =>
				Effect.succeed(recordType === "AAAA" ? ["2001:db8::1"] : ["93.184.216.34"])
			const v6 = yield* probeWith(
				lookup,
				dnsConfig({ recordType: "AAAA", expected: "2001:DB8:0:0::0001" }),
			)
			assert.isTrue(v6.ok)
			const v4 = yield* probeWith(lookup, dnsConfig({ expected: "93.184.216.034" }))
			assert.isTrue(v4.ok)
			const other = yield* probeWith(lookup, dnsConfig({ recordType: "AAAA", expected: "2001:db8::2" }))
			assert.isFalse(other.ok)
		}),
	)

	it.effect("a mismatch lists what it found", () =>
		Effect.gen(function* () {
			const outcome = yield* probeWith(zoneLookup, dnsConfig({ expected: "203.0.113.9" }))
			assert.deepStrictEqual(
				{ ok: outcome.ok, error: outcome.error, type: outcome.errorType },
				{
					ok: false,
					error: "A records for example.com are 93.184.216.34, 93.184.216.35, expected 203.0.113.9",
					type: "assertion",
				},
			)
		}),
	)

	it.effect("a mismatch never quotes private addresses or internal names", () =>
		Effect.gen(function* () {
			const lookup: DnsLookup = (_, recordType) =>
				Effect.succeed(
					recordType === "A"
						? ["10.0.0.7", "93.184.216.34", "169.254.169.254"]
						: recordType === "CNAME"
							? ["db.internal."]
							: ["fd12:3456:789a::1"],
				)
			const mixed = yield* probeWith(lookup, dnsConfig({ expected: "203.0.113.9" }))
			assert.strictEqual(
				mixed.error,
				"A records for example.com are 93.184.216.34 and 2 more, expected 203.0.113.9",
			)
			const internal = yield* probeWith(
				lookup,
				dnsConfig({ recordType: "CNAME", expected: "edge.example.net" }),
			)
			assert.strictEqual(
				internal.error,
				"example.com resolved to 1 CNAME record, none matched edge.example.net",
			)
			const privateV6 = yield* probeWith(
				lookup,
				dnsConfig({ recordType: "AAAA", expected: "2001:db8::1" }),
			)
			assert.notInclude(privateV6.error ?? "", "fd12")
			assert.strictEqual(privateV6.errorType, "assertion")
		}),
	)

	it.effect("a private address never confirms an expected answer", () =>
		Effect.gen(function* () {
			const lookup: DnsLookup = (_, recordType) =>
				Effect.succeed(recordType === "A" ? ["10.0.0.7", "93.184.216.34"] : ["fd12:3456:789a::1"])
			const v4 = yield* probeWith(lookup, dnsConfig({ expected: "10.0.0.7" }))
			assert.deepStrictEqual(
				{ ok: v4.ok, error: v4.error, type: v4.errorType },
				{
					ok: false,
					error: "A records for example.com are 93.184.216.34 and 1 more, expected 10.0.0.7",
					type: "assertion",
				},
			)
			const v6 = yield* probeWith(
				lookup,
				dnsConfig({ recordType: "AAAA", expected: "fd12:3456:789a::1" }),
			)
			assert.isFalse(v6.ok)
			assert.isTrue((yield* probeWith(lookup, dnsConfig({ expected: "93.184.216.34" }))).ok)
		}),
	)

	it.effect("rejects blocked hostnames and private IP literals at probe time without querying DNS", () =>
		Effect.gen(function* () {
			const queried: Array<string> = []
			const lookup: DnsLookup = (hostname) =>
				Effect.sync(() => {
					queried.push(hostname)
					return ["93.184.216.34"]
				})
			for (const hostname of [
				"localhost",
				"localhost.",
				"metadata.google.internal",
				"db.internal",
				"api.svc.cluster.local",
				"127.0.0.1",
				"169.254.169.254",
				"::1",
				"[fd12:3456:789a::1]",
			]) {
				const outcome = yield* probeWith(lookup, dnsConfig({ hostname }))
				assert.isFalse(outcome.ok, `expected ${hostname} to be refused`)
				assert.strictEqual(outcome.errorType, "ssrf_refused", `expected ssrf_refused for ${hostname}`)
			}
			assert.lengthOf(queried, 0)
		}),
	)

	it.effect("rejects private A/AAAA answers and internal CNAME/MX/NS targets even without expected", () =>
		Effect.gen(function* () {
			const lookup: DnsLookup = (_, recordType) => {
				switch (recordType) {
					case "A":
						return Effect.succeed(["10.0.0.7"])
					case "AAAA":
						return Effect.succeed(["fd12:3456:789a::1"])
					case "CNAME":
						return Effect.succeed(["db.internal."])
					case "MX":
						return Effect.succeed(["mail.localhost."])
					case "NS":
						return Effect.succeed(["ns1.cluster.local."])
					case "TXT":
						return Effect.succeed(["v=spf1 ~all"])
				}
			}
			for (const recordType of ["A", "AAAA", "CNAME", "MX", "NS"] as const) {
				const outcome = yield* probeWith(lookup, dnsConfig({ recordType }))
				assert.isFalse(outcome.ok, `expected ${recordType} private/internal answer to fail`)
				assert.strictEqual(outcome.errorType, "ssrf_refused")
			}
			// Internal CNAME target also cannot confirm an explicit expected value.
			const internalExpected = yield* probeWith(
				lookup,
				dnsConfig({ recordType: "CNAME", expected: "db.internal" }),
			)
			assert.isFalse(internalExpected.ok)
			assert.strictEqual(internalExpected.errorType, "assertion")
			// Mixed public + private A answers fail when expected is omitted.
			const mixedLookup: DnsLookup = () => Effect.succeed(["93.184.216.34", "169.254.169.254"])
			const mixed = yield* probeWith(mixedLookup, dnsConfig({ recordType: "A" }))
			assert.isFalse(mixed.ok)
			assert.strictEqual(mixed.errorType, "ssrf_refused")
		}),
	)

	it.effect("accepts RFC 7505 null MX records both without expected and with expected='.'", () =>
		Effect.gen(function* () {
			const nullMxLookup: DnsLookup = () => Effect.succeed(["."])
			const emptyExchangeLookup: DnsLookup = () => Effect.succeed([""])
			assert.isTrue((yield* probeWith(nullMxLookup, dnsConfig({ recordType: "MX" }))).ok)
			assert.isTrue(
				(yield* probeWith(nullMxLookup, dnsConfig({ recordType: "MX", expected: "." }))).ok,
			)
			assert.isTrue((yield* probeWith(emptyExchangeLookup, dnsConfig({ recordType: "MX" }))).ok)
			assert.isTrue(
				(yield* probeWith(emptyExchangeLookup, dnsConfig({ recordType: "MX", expected: "." }))).ok,
			)
			const mismatch = yield* probeWith(
				emptyExchangeLookup,
				dnsConfig({ recordType: "MX", expected: "mail.example.com" }),
			)
			assert.isFalse(mismatch.ok)
			assert.strictEqual(
				mismatch.error,
				"MX records for example.com are ., expected mail.example.com",
			)
		}),
	)

	it.effect("NXDOMAIN and a missing record type are different sentences", () =>
		Effect.gen(function* () {
			const nx = yield* probeWith(zoneLookup, dnsConfig({ hostname: "nope.example.org" }))
			assert.deepStrictEqual(
				{ ok: nx.ok, error: nx.error, type: nx.errorType },
				{ ok: false, error: "nope.example.org does not exist (NXDOMAIN)", type: "dns" },
			)
			const nodata = yield* probeWith(zoneLookup, dnsConfig({ recordType: "AAAA" }))
			assert.strictEqual(nodata.error, "example.com has no AAAA records")
		}),
	)

	it.effect("times out after the configured timeout", () =>
		Effect.gen(function* () {
			const fiber = yield* Effect.forkChild(
				probeWith(() => Effect.never, dnsConfig({ timeoutMs: 2_000 })),
			)
			yield* TestClock.adjust(Duration.seconds(2))
			const outcome = yield* Fiber.join(fiber)
			assert.deepStrictEqual(
				{ error: outcome.error, type: outcome.errorType },
				{ error: "DNS query timed out after 2 s", type: "timeout" },
			)
		}),
	)
})
