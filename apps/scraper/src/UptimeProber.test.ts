import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Option } from "effect"
import { FetchHttpClient } from "effect/http"
import { HostResolver } from "@maple/safe-fetch/dns"
import { endedSpansNamed, makeCapturingTracer } from "./testing/capturing-tracer"
import { type RecordedRequest, stubFetch } from "./testing/stub-fetch"
import { fixedResolver, httpConfig, mkUptimeTarget } from "./testing/uptime"
import { UptimeDnsProbe } from "./UptimeDnsProbe"
import { UptimeHttpProbe } from "./UptimeHttpProbe"
import { UptimeMultiStepProbe } from "./UptimeMultiStepProbe"
import { UptimeProber } from "./UptimeProber"
import { UptimeSpanExporter } from "./UptimeSpanExporter"
import { toOtlpSpan, type UptimeCheckSpan } from "./UptimeSpans"
import { UptimeTcpProbe } from "./UptimeTcpProbe"
import * as Arr from "effect/Array"

const proberLayer = (exported: Array<UptimeCheckSpan>) =>
	UptimeProber.layer.pipe(
		Layer.provide(
			Layer.mergeAll(
				UptimeMultiStepProbe.layer.pipe(Layer.provideMerge(UptimeHttpProbe.layer)),
				UptimeTcpProbe.layer,
				UptimeDnsProbe.layer,
				Layer.succeed(UptimeSpanExporter, {
					record: (span) => Effect.sync(() => void exported.push(span)),
					pending: Effect.succeed(0),
					run: Effect.never,
				}),
			),
		),
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(
			Layer.succeed(HostResolver, fixedResolver(new Map([["api.example.com", ["93.184.216.34"]]]))),
		),
	)

describe("UptimeProber", () => {
	it.effect("the target sees the same trace and span ids the exported span and the report carry", () =>
		Effect.gen(function* () {
			const exported: Array<UptimeCheckSpan> = []
			const recorded: Array<RecordedRequest> = []
			const tracer = makeCapturingTracer()
			const report = yield* Effect.gen(function* () {
				const prober = yield* UptimeProber
				return yield* prober.check(mkUptimeTarget({ revision: 1_700_000_000_000 }))
			}).pipe(
				Effect.provide(Layer.merge(proberLayer(exported), tracer.layer)),
				Effect.provideService(
					FetchHttpClient.Fetch,
					stubFetch(recorded, () => new Response("", { status: 503 })),
				),
			)

			const span = toOtlpSpan(Arr.getUnsafe(exported, 0))
			assert.match(span.traceId, /^[0-9a-f]{32}$/)
			assert.match(span.spanId, /^[0-9a-f]{16}$/)
			assert.strictEqual(recorded[0]?.headers.traceparent, `00-${span.traceId}-${span.spanId}-01`)
			assert.strictEqual(report.traceId, span.traceId)
			// A failed check is retried once under the same ids, and the retry's result is reported.
			assert.strictEqual(recorded.length, 2)
			assert.strictEqual(recorded[1]?.headers.traceparent, recorded[0]?.headers.traceparent)
			// The report names the settings it ran against, so the API can spot a stale target.
			assert.strictEqual(report.targetRevision, 1_700_000_000_000)
			assert.deepStrictEqual(
				{ ok: report.ok, statusCode: report.statusCode, error: report.error },
				{ ok: false, statusCode: 503, error: "Status 503, expected 2xx" },
			)

			// The scraper's own span records the check without erroring: a down target is not our fault.
			const [self] = endedSpansNamed(tracer.ended, "uptime.check")
			assert.strictEqual(self?.attributes.get("maple.uptime.ok"), false)
			assert.strictEqual(self?.attributes.get("maple.uptime.kind"), "http")
			assert.strictEqual(self?.exit._tag, "Success")
		}),
	)

	const checkWith = (respond: () => Response, config?: Record<string, unknown>, scheduledAtMs?: number) =>
		Effect.gen(function* () {
			const exported: Array<UptimeCheckSpan> = []
			const recorded: Array<RecordedRequest> = []
			const report = yield* Effect.gen(function* () {
				const prober = yield* UptimeProber
				return yield* prober.check(
					mkUptimeTarget(config === undefined ? {} : { config }),
					scheduledAtMs,
				)
			}).pipe(
				Effect.provide(proberLayer(exported)),
				Effect.provideService(FetchHttpClient.Fetch, stubFetch(recorded, respond)),
			)
			return { report, span: toOtlpSpan(Arr.getUnsafe(exported, 0)), requests: recorded.length }
		})

	const attribute = (span: ReturnType<typeof toOtlpSpan>, key: string) =>
		Option.getOrUndefined(
			Option.map(
				Arr.findFirst(span.attributes, (attribute) => attribute.key === key),
				(attribute) => attribute.value,
			),
		)

	it.effect("a check that fails once and then answers is up, and its span says why it retried", () =>
		Effect.gen(function* () {
			let calls = 0
			const { report, span, requests } = yield* checkWith(() =>
				calls++ === 0 ? new Response("", { status: 503 }) : new Response("ok", { status: 200 }),
			)
			assert.strictEqual(requests, 2)
			assert.deepStrictEqual(
				{ ok: report.ok, statusCode: report.statusCode },
				{ ok: true, statusCode: 200 },
			)
			assert.deepStrictEqual(attribute(span, "maple.uptime.retried_after"), {
				stringValue: "Status 503, expected 2xx",
			})
		}),
	)

	it.effect("a check that answers the first time is not retried", () =>
		Effect.gen(function* () {
			const { report, span, requests } = yield* checkWith(() => new Response("ok", { status: 200 }))
			assert.strictEqual(requests, 1)
			assert.isTrue(report.ok)
			assert.isUndefined(attribute(span, "maple.uptime.retried_after"))
		}),
	)

	it.effect("a retry that could outlast the check interval is skipped", () =>
		Effect.gen(function* () {
			const respond = () => new Response("", { status: 503 })
			const tight = yield* checkWith(respond, httpConfig({ timeoutMs: 30_000 }))
			assert.strictEqual(tight.requests, 1)
			assert.isUndefined(attribute(tight.span, "maple.uptime.retried_after"))
			const fits = yield* checkWith(respond, httpConfig({ timeoutMs: 20_000 }))
			assert.strictEqual(fits.requests, 2)
			// Time spent waiting for a permit counts: the interval began when the scheduler started it.
			const waited = yield* checkWith(respond, httpConfig({ timeoutMs: 20_000 }), -15_000)
			assert.strictEqual(waited.requests, 1)
		}),
	)

	it.effect("a failed check that may change state on the target is not sent twice", () =>
		Effect.gen(function* () {
			const post = yield* checkWith(
				() => new Response("", { status: 503 }),
				httpConfig({ method: "POST", body: "{}" }),
			)
			const multistep = yield* checkWith(() => new Response("", { status: 503 }), {
				_tag: "multistep",
				timeoutMs: 30_000,
				steps: [
					{
						name: "Log in",
						method: "POST",
						url: "https://api.example.com/login",
						headers: {},
						assertions: [],
						extract: [],
					},
				],
			})
			for (const { report, span, requests } of [post, multistep]) {
				assert.strictEqual(requests, 1)
				assert.isFalse(report.ok)
				assert.isUndefined(attribute(span, "maple.uptime.retried_after"))
			}
		}),
	)
})
