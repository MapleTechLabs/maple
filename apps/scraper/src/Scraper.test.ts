import { readFileSync } from "node:fs"
import { join } from "node:path"
import { assert, describe, it } from "@effect/vitest"
import {
	Duration,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Result,
	Schema,
	Semaphore,
	Array as Arr,
	Record as Rec,
} from "effect"
import { TestClock } from "effect/testing"
import { InternalScrapeTarget } from "@maple/domain/http/scraper-internal"
import { convertFamiliesToOtlp, parsePrometheusText, type OtlpExportRequest } from "@maple/prometheus-otlp"
import { OtlpIngest } from "./OtlpIngest"
import { scrapeError, type ScrapeError, type ScrapeFailureReason } from "./ScrapeError"
import { otlpContext, Scraper } from "./Scraper"
import { TargetFetcher } from "./TargetFetcher"
import type { TargetGroup } from "./TargetRegistry"
import { endedSpansNamed, makeCapturingTracer } from "./testing/capturing-tracer"

const decodeTarget = Schema.decodeUnknownSync(InternalScrapeTarget)

const TARGET = decodeTarget({
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "org_test",
	name: "Node Exporter",
	serviceName: "node",
	targetType: "prometheus",
	url: "http://node.example.com:9100/metrics",
	scrapeUrl: "http://node.example.com:9100/metrics",
	authHeaders: {},
	subTargetKey: null,
	scrapeIntervalSeconds: 15,
	labels: { env: "prod" },
	ingestKey: "maple_pk_org",
})

interface Harness {
	readonly sent: Array<{ ingestKey: string; request: OtlpExportRequest }>
	fetch: (target: InternalScrapeTarget) => Effect.Effect<string, ScrapeError>
	send: () => Effect.Effect<void, ScrapeError>
}

const makeHarness = (): Harness => ({
	sent: [],
	fetch: () => Effect.succeed("# TYPE up gauge\nup 1\n"),
	send: () => Effect.void,
})

const scraperLayer = (harness: Harness) =>
	Scraper.layer.pipe(
		Layer.provide(
			Layer.mergeAll(
				Layer.succeed(TargetFetcher, {
					fetch: (target) => Effect.suspend(() => harness.fetch(target)),
				}),
				Layer.succeed(OtlpIngest, {
					send: (ingestKey, request) =>
						Effect.suspend(() => {
							harness.sent.push({ ingestKey, request })
							return harness.send()
						}),
				}),
			),
		),
	)

const cycle = (harness: Harness, targets: TargetGroup) =>
	Effect.gen(function* () {
		const scraper = yield* Scraper
		return yield* scraper.scrapeCycle(targets, (yield* Semaphore.make(10)).withPermits(1))
	}).pipe(Effect.provide(scraperLayer(harness)))

/** A one-target cycle, failing with that target's result. */
const scrape = (harness: Harness, target: InternalScrapeTarget = TARGET) =>
	Effect.flatMap(cycle(harness, [target]), (outcome) =>
		Effect.fromResult(Arr.getUnsafe(outcome.scrapes, 0).result),
	)

const branch = (key: string) =>
	decodeTarget({
		...TARGET,
		subTargetKey: key,
		url: `https://${key}.example.com/metrics`,
		scrapeUrl: `https://${key}.example.com/metrics`,
	})

describe("Scraper", () => {
	it.effect("exports one OTLP request with the org's ingest key and target attribution", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			const result = yield* scrape(harness)

			assert.deepStrictEqual(result, { samplesScraped: 1, samplesExported: 1 })
			assert.lengthOf(harness.sent, 1)
			assert.strictEqual(Arr.getUnsafe(harness.sent, 0).ingestKey, "maple_pk_org")
			const resource = Arr.getUnsafe(Arr.getUnsafe(harness.sent, 0).request.resourceMetrics, 0)
			const attrs = Rec.fromEntries(
				Arr.map(resource.resource.attributes, (attr) => [attr.key, attr.value.stringValue]),
			)
			// Org attribution comes from the ingest key at the gateway, never the client.
			assert.deepStrictEqual(attrs, {
				"service.name": "node",
				maple_scrape_target_id: TARGET.id,
				maple_scrape_target_name: "Node Exporter",
			})
			assert.strictEqual(Arr.getUnsafe(resource.scopeMetrics, 0).scope.name, "maple-prometheus-scraper")
		}),
	)

	it.effect("fails a 200 that is a web page, and passes an exposition with no samples", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			harness.fetch = () => Effect.succeed("<!doctype html>\n<title>Sign in</title>\n")
			const error = yield* Effect.flip(scrape(harness))
			assert.strictEqual(error.reason, "target_rejected")
			assert.include(error.message, "no Prometheus metrics")

			yield* Effect.forEach(["", "# EOF\n", "# TYPE up gauge\n"], (body) => {
				harness.fetch = () => Effect.succeed(body)
				return scrape(harness)
			})
			assert.lengthOf(harness.sent, 0)
		}),
	)

	// A billing block is the ingest key's, so it fails every delivered sub-target.
	// Its span lives on `OtlpIngest.send`; the fetch spans stay Ok.
	it.effect("closes only a scrape_failed failure as an error", () =>
		Effect.gen(function* () {
			const tracer = makeCapturingTracer()
			const harness = makeHarness()
			const reasons: ReadonlyArray<ScrapeFailureReason> = [
				"auth_failed",
				"target_rejected",
				"rate_limited",
				"scrape_failed",
			]
			yield* Effect.forEach(reasons, (reason) => {
				harness.fetch = () => Effect.fail(scrapeError({ message: "failed", reason }))
				return cycle(harness, [TARGET]).pipe(Effect.provide(tracer.layer))
			})

			const spans = endedSpansNamed(tracer.ended, "scraper.scrape_target")
			assert.deepStrictEqual(
				Arr.map(spans, (span) => Exit.isFailure(span.exit)),
				[false, false, false, true],
			)
			assert.deepStrictEqual(
				Arr.map(spans, (span) => String(span.attributes.get("error.type"))),
				[...reasons],
			)
		}),
	)

	it.effect("attributes a shared delivery failure to every delivered sub-target", () =>
		Effect.gen(function* () {
			const tracer = makeCapturingTracer()
			const harness = makeHarness()
			harness.send = () =>
				Effect.fail(
					scrapeError({
						message: "ingest gateway rejected metrics: billing limit reached (HTTP 402)",
						reason: "delivery_blocked",
						statusCode: 402,
					}),
				)
			const outcome = yield* cycle(harness, [branch("main"), branch("dev")]).pipe(
				Effect.provide(tracer.layer),
			)

			assert.strictEqual(outcome.deliveryFailure?.reason, "delivery_blocked")
			const errors = Arr.map(outcome.scrapes, (scrape) =>
				Result.isFailure(scrape.result) ? scrape.result.failure : null,
			)
			assert.deepStrictEqual(
				Arr.map(errors, (error) => error?.reason),
				["delivery_blocked", "delivery_blocked"],
			)
			assert.deepStrictEqual(
				Arr.map(errors, (error) => error?.targetHost),
				["main.example.com", "dev.example.com"],
			)
			for (const span of endedSpansNamed(tracer.ended, "scraper.scrape_target")) {
				assert.isTrue(Exit.isSuccess(span.exit))
			}
		}),
	)

	it.effect("isolates a failing sub-target: the rest are delivered, it reports its own error", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			harness.fetch = (target) =>
				target.subTargetKey === "broken"
					? Effect.fail(
							scrapeError({
								message: "returned HTTP 503",
								reason: "rate_limited",
								statusCode: 503,
							}),
						)
					: Effect.succeed("up 1\n")
			const outcome = yield* cycle(harness, [branch("main"), branch("broken"), branch("dev")])

			assert.lengthOf(harness.sent, 1)
			assert.lengthOf(Arr.getUnsafe(harness.sent, 0).request.resourceMetrics, 2)
			assert.isNull(outcome.deliveryFailure)
			const byKey = new Map(
				Arr.map(outcome.scrapes, (scrape) => [scrape.target.subTargetKey, scrape.result]),
			)
			assert.isTrue(Result.isSuccess(byKey.get("main")!))
			assert.isTrue(Result.isSuccess(byKey.get("dev")!))
			const broken = byKey.get("broken")!
			assert.isTrue(Result.isFailure(broken))
			if (Result.isFailure(broken)) assert.include(broken.failure.message, "broken.example.com")
		}),
	)

	// TARGET is a 15s target: a lone one may take 14s, a shared one gets 7.5s.
	it.effect("caps a stalled branch at half the interval only when it shares a cycle", () =>
		Effect.gen(function* () {
			const harness = makeHarness()
			harness.fetch = (target) =>
				target.subTargetKey === "dev"
					? Effect.as(Effect.sleep(Duration.seconds(10)), "up 1\n")
					: Effect.succeed("up 1\n")
			const shared = yield* Effect.forkChild(cycle(harness, [branch("main"), branch("dev")]))
			yield* TestClock.adjust(Duration.seconds(8))
			const outcome = yield* Fiber.join(shared)
			const dev = Option.getOrThrow(
				Arr.findFirst(outcome.scrapes, (scrape) => scrape.target.subTargetKey === "dev"),
			)
			assert.isTrue(Result.isFailure(dev.result))
			if (Result.isFailure(dev.result)) assert.include(dev.result.failure.message, "request timed out")
			assert.strictEqual(dev.durationMs, 7_500)
			assert.lengthOf(harness.sent, 1)

			const lone = yield* Effect.forkChild(cycle(harness, [branch("dev")]))
			yield* TestClock.adjust(Duration.seconds(10))
			const loneOutcome = yield* Fiber.join(lone)
			assert.isTrue(Result.isSuccess(Arr.getUnsafe(loneOutcome.scrapes, 0).result))
			assert.strictEqual(Arr.getUnsafe(loneOutcome.scrapes, 0).durationMs, 10_000)
		}),
	)
})

describe("gateway contract fixture", () => {
	it("matches the fixture apps/ingest's scraper_contract Rust test deserializes", () => {
		const body = Arr.join(
			[
				"# HELP http_requests Total requests.",
				"# TYPE http_requests counter",
				'http_requests_total{code="200"} 100 # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736",span_id="00f067aa0ba902b7"} 1 1749999990.5',
				"# TYPE up gauge",
				"up 1",
				"# TYPE lat histogram",
				'lat_bucket{le="0.1"} 1 # {trace_id="4bf92f3577b34da6a3ce929d0e0e4736",span_id="00f067aa0ba902b7",route="/x"} 0.05',
				'lat_bucket{le="+Inf"} 10',
				"lat_sum 42.5",
				"lat_count 10",
				"# TYPE rpc summary",
				'rpc{quantile="0.5"} 0.05',
				"rpc_sum 102.1",
				"rpc_count 800",
			],
			"\n",
		)

		const { request } = convertFamiliesToOtlp(
			parsePrometheusText(body).families,
			otlpContext(TARGET, 1750000000000),
		)
		const fixture: unknown = JSON.parse(
			readFileSync(join(import.meta.dirname, "__fixtures__", "otlp-export.json"), "utf8"),
		)

		// Changed the converter or `otlpContext` on purpose? Regenerate the fixture
		// AND re-run `cargo test scraper_contract` in apps/ingest.
		assert.deepStrictEqual(request, fixture)
	})
})
