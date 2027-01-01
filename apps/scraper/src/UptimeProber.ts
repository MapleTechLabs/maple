import { randomBytes } from "node:crypto"
import { probe } from "@maple-dev/probes/probe"
import { Number as Num, Clock, Context, Effect, Layer, Metric, Option } from "effect"
import { UptimeCheckReport, type UptimeProbeTarget } from "@maple/domain/uptime"
import { uptimeChecksTotal } from "./Metrics"
import { UptimeDnsProbe } from "./UptimeDnsProbe"
import { UptimeHttpProbe } from "./UptimeHttpProbe"
import { UptimeMultiStepProbe } from "./UptimeMultiStepProbe"
import { type CheckTraceContext, failed, type ProbeOutcome } from "./UptimeProbe"
import { UptimeSpanExporter } from "./UptimeSpanExporter"
import { UptimeTcpProbe } from "./UptimeTcpProbe"

/** Fresh W3C ids: 16 random bytes for the trace, 8 for the span. */
export const newTraceContext = Effect.sync((): CheckTraceContext => ({
	traceId: randomBytes(16).toString("hex"),
	spanId: randomBytes(8).toString("hex"),
}))

export interface UptimeProberApi {
	/**
	 * Run one check, buffer its span for the org's traces, and return the report for the API.
	 * Never fails: a down target is an `ok: false` report, and span export is fire and forget.
	 * `scheduledAtMs` is when the caller's interval began (before any permit wait); it bounds the retry.
	 */
	readonly check: (target: UptimeProbeTarget, scheduledAtMs?: number) => Effect.Effect<UptimeCheckReport>
}

export class UptimeProber extends Context.Service<UptimeProber, UptimeProberApi>()(
	"@maple/scraper/UptimeProber",
	{
		make: Effect.gen(function* () {
			const http = yield* UptimeHttpProbe
			const tcp = yield* UptimeTcpProbe
			const dns = yield* UptimeDnsProbe
			const multistep = yield* UptimeMultiStepProbe
			const exporter = yield* UptimeSpanExporter

			const runProbe = (config: UptimeProbeTarget["config"], trace: CheckTraceContext) => {
				switch (config._tag) {
					case "http":
						return http.probe(config, trace)
					case "tcp":
						return tcp.probe(config)
					case "dns":
						return dns.probe(config)
					case "multistep":
						return multistep.probe(config, trace)
				}
			}

			// `root`: loops fork inside `uptime.reconcile` and would otherwise nest every check under it.
			const check = Effect.fn("uptime.check", { root: true })(function* (
				target: UptimeProbeTarget,
				scheduledAtMs?: number,
			) {
				const kind = target.config._tag
				const trace = yield* newTraceContext
				const startedAtMs = yield* Clock.currentTimeMillis
				// How long the check waited for a permit.
				probe("uptime.check", { queuedMs: Num.subtract(startedAtMs, scheduledAtMs ?? startedAtMs) })
				// A probe that dies (a bug, a runtime refusing a request) is a failed check, never a stopped loop.
				const attempt = runProbe(target.config, trace).pipe(
					Effect.catchDefect((defect) =>
						Effect.as(
							Effect.logWarning("Uptime check failed unexpectedly").pipe(
								Effect.annotateLogs({
									"maple.uptime.monitor_id": target.id,
									error: String(defect),
								}),
							),
							failed(0, "transport", "The check could not run"),
						),
					),
				)
				const first: ProbeOutcome = yield* attempt
				// One immediate retry, so a lost packet on a fresh connection is not a failed check. A POST
				// or multi-step check is not repeated: the target may already have changed state.
				const mayChangeState =
					kind === "multistep" || (target.config._tag === "http" && target.config.method === "POST")
				// A retry that could run past the interval is skipped, so a stalled target keeps its cadence.
				const currentTimeMs = yield* Clock.currentTimeMillis
				const elapsedMs = Num.subtract(currentTimeMs, scheduledAtMs ?? startedAtMs)
				const fitsInterval =
					Num.sum(elapsedMs, target.config.timeoutMs) < Num.multiply(target.intervalSeconds, 1000)
				const outcome: ProbeOutcome =
					first.ok || mayChangeState || !fitsInterval
						? first
						: { ...(yield* attempt), retriedAfter: first.error ?? "Check failed" }
				const endedAtMs = yield* Clock.currentTimeMillis

				yield* Effect.annotateCurrentSpan({
					orgId: target.orgId,
					"maple.uptime.monitor_id": target.id,
					"maple.uptime.kind": kind,
					"maple.uptime.ok": outcome.ok,
				})
				yield* Metric.update(
					Metric.withAttributes(uptimeChecksTotal, { kind, ok: String(outcome.ok) }),
					1,
				)
				yield* exporter.record({
					ingestKey: target.ingestKey,
					monitor: target,
					trace,
					startedAtMs,
					endedAtMs,
					outcome,
				})
				return new UptimeCheckReport({
					monitorId: target.id,
					checkedAt: startedAtMs,
					ok: outcome.ok,
					durationMs: outcome.durationMs,
					statusCode: outcome.statusCode,
					error: outcome.error,
					traceId: trace.traceId,
					...Option.match(Option.fromUndefinedOr(target.revision), {
						onNone: () => undefined,
						onSome: (revision) => ({ targetRevision: revision }),
					}),
					...Option.match(Option.fromUndefinedOr(outcome.certificate), {
						onNone: () => undefined,
						onSome: (certificate) => ({ certificate }),
					}),
				})
			})

			return { check } satisfies UptimeProberApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
