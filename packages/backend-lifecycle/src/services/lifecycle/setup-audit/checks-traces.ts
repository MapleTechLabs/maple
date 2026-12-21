import { Number as Num, Order, Result, Array as Arr, String as Str } from "effect"
import type { AuditCheck, TraceCompletenessInputs } from "./types"
import { PASS, conj, fail, percent, plural, quoteSafely, sharePercent } from "./helpers"

// Trace-completeness checks read a short, lagged, possibly trace-sampled window, so they speak in
// rates and never claim exact counts. Crucially they cannot detect ingest loss: the warehouse only
// ever sees what arrived.
// Every finding below is phrased as an internal-consistency result, which is what it actually is.

/** Below this many observed children a service's orphan rate is noise. */
const TRACE_MIN_SAMPLE = 50
/** Orphan share above which the gap is structural rather than incidental. */
const TRACE_GAP_RATIO = 0.1
/** Share of traces without a root span above which TRC-02 warns; it never goes past warn. */
const ROOTLESS_WARN_RATIO = 0.001
/** One rootless trace is a crashed request or a restart; from two on, TRC-02 reports at least `info`. */
const ROOTLESS_MIN_TRACES = 2
/** Above this share, trace context is created upstream of everything instrumented. */
const ROOTLESS_SYSTEMIC_RATIO = 0.95
/** Share of orphans that must sit inside sampled traces before sampling is the better explanation. */
const SAMPLING_EXPLAINS_RATIO = 0.5
/** Sampled hits a service needs before a trace check names it; fewer is anecdote, rolled into a count. */
const TRACE_NAMED_MIN_HITS = 3
/** Routes named per service on TRC-04. */
const INBOUND_ROUTE_LIMIT = 3

/** Orphans whose parent should have arrived: neither dropped by sampling nor sent from outside. */
const missingParents = (row: TraceCompletenessInputs["orphans"][number]): number =>
	Num.subtract(Num.subtract(row.orphanCount, row.sampledOrphanCount), row.externalParentCount)

export const traceCompletenessChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "TRC-01",
		category: "traces",
		title: "Spans arrive with their parent",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Either the caller's span never arrived (check its exporter and that `traceparent` survives the hop), or the caller modeled the outbound call as an `Internal` span — which also hides that call from the service map.",
		evaluate: ({ warehouse }) => {
			const traces = warehouse?.traceCompleteness
			if (!traces) return PASS
			const broken = Arr.map(
				Arr.filter(traces.orphans, (row) => {
					if (row.childCount < TRACE_MIN_SAMPLE) return false
					// Sampled orphans are TRC-03's; orphans continuing an outside caller are TRC-04's.
					return Num.divideUnsafe(missingParents(row), row.childCount) > TRACE_GAP_RATIO
				}),
				(row) => ({
					kind: "service" as const,
					name: row.serviceName,
					note: `${percent(missingParents(row), row.childCount)} of entry spans reference a parent that never arrived${
						row.sampleTraceIds[0] ? ` (e.g. trace ${row.sampleTraceIds[0]})` : ""
					}`,
				}),
			)
			return broken.length === 0
				? PASS
				: fail(
						`${plural(broken.length, "service")} ${conj(broken.length, "receives", "receive")} spans whose parent span is missing, so those traces render as fragments rather than one end-to-end view. Traces that start at an inbound request with no root anywhere are counted under TRC-04 instead: their caller is either an outside client or an upstream service of yours that is not exporting.`,
						broken,
					)
		},
	},
	{
		id: "TRC-02",
		category: "traces",
		title: "Traces have a root span",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"A root span is exported when it ends, so it is the span most often lost: make sure the process flushes the exporter before it exits or is frozen (serverless handlers, CLI commands, worker shutdown). If an uninstrumented proxy or gateway starts the trace, instrument it or let your ingress service start the trace instead. A root that stays open for more than a few minutes (a WebSocket session, a long job) also reads as missing until it ends; start a new trace per message or step and link it instead.",
		evaluate: ({ warehouse }) => {
			const traces = warehouse?.traceCompleteness
			const org = traces?.rootless[0]
			if (!traces || !org) return PASS
			// Sampled traces are the sampler's doing and external-parent ones TRC-04's: neither lost a root.
			const rows = Arr.map(traces.rootless, (row) => ({
				...row,
				missing: Num.subtract(
					Num.subtract(row.rootlessCount, row.sampledRootlessCount),
					row.externalParentCount,
				),
			}))
			const total = Num.subtract(org.orgTraceCount, org.orgExternalParentCount)
			const missing = Num.subtract(
				Num.subtract(org.orgRootlessCount, org.orgSampledRootlessCount),
				org.orgExternalParentCount,
			)
			// A service with fewer than TRACE_MIN_SAMPLE sampled traces only adds to the org rate: its own
			// misses can't fail the check or name it, or one lost root in 15 traces flips the result.
			const judged = (row: (typeof rows)[number]) => row.traceCount >= TRACE_MIN_SAMPLE
			const judgedMissing = Arr.reduce(Arr.filter(rows, judged), 0, (sum, row) =>
				Num.sum(sum, row.missing),
			)
			if (missing < ROOTLESS_MIN_TRACES || judgedMissing < ROOTLESS_MIN_TRACES) return PASS
			const ratio = Num.divideUnsafe(missing, total)
			// Below the minimum sample a rate is noise, so it never escalates past info. A lost root
			// distorts a waterfall but loses no data or alerts, so it caps at warn.
			const severity = total < TRACE_MIN_SAMPLE || ratio <= ROOTLESS_WARN_RATIO ? "info" : "warn"

			// Sampled counts are a fraction of the real ones; say so wherever a count appears.
			const modulus = traces.traceSampleModulus
			const sampleNote = modulus > 1 ? ` in a 1-in-${modulus} sample` : ""
			const losing = Arr.filter(rows, (row) => row.missing > 0)
			const nameable = (row: (typeof rows)[number]) =>
				judged(row) && row.missing >= TRACE_NAMED_MIN_HITS
			const unnamed = Arr.filter(losing, (row) => !nameable(row)).length
			const others =
				unnamed === 0
					? ""
					: ` ${plural(unnamed, "other service")} ${conj(unnamed, "loses", "lose")} a root on too few sampled traces to name.`
			const affected = Arr.map(
				Arr.filter(losing, nameable).sort((a, b) => Num.subtract(b.missing, a.missing)),
				(row) => ({
					kind: "service" as const,
					name: row.entryService,
					note: `${sharePercent(row.missing, row.traceCount)} of traces starting here have no root (${row.missing} of ${row.traceCount}${sampleNote})`,
				}),
			)

			// One upstream fact, not N service defects — but only when every sizable service shows it,
			// so the rows must cover every trace (none cut by the query's row cap).
			const sizable = Arr.filter(rows, (row) => row.traceCount >= TRACE_MIN_SAMPLE)
			const everyService =
				Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.traceCount)) === org.orgTraceCount
			const systemic =
				ratio > ROOTLESS_SYSTEMIC_RATIO &&
				everyService &&
				sizable.length > 0 &&
				Arr.every(
					sizable,
					(row) => Num.divideUnsafe(row.missing, row.traceCount) > ROOTLESS_SYSTEMIC_RATIO,
				)
			if (systemic) {
				return {
					...fail(
						"Essentially every trace arrives without a root span, across all services. Trace context is being created upstream of your instrumented services — typically a proxy, gateway or load balancer that injects `traceparent` but exports no spans of its own.",
						affected,
					),
					severity,
				}
			}

			const perHour = Num.round(
				Num.divideUnsafe(Num.multiply(Num.multiply(missing, modulus), 60), traces.windowMinutes),
				0,
			)
			const counts =
				modulus > 1
					? `about ${perHour.toLocaleString("en-US")} traces an hour, estimated from a 1-in-${modulus} trace sample over ${plural(traces.windowMinutes, "minute")}`
					: `${missing} of ${total} traces over ${plural(traces.windowMinutes, "minute")}`
			return {
				...fail(
					`${sharePercent(missing, total)} of traces have no root span: ${counts}. Their duration and waterfall start at the first span that did arrive, so both are wrong.${others}`,
					affected,
				),
				severity,
			}
		},
	},
	{
		id: "TRC-03",
		category: "traces",
		title: "Sampling is applied consistently across services",
		severity: "info",
		needsWarehouse: true,
		fixHint:
			"Use a consistent-probability sampler with the same ratio in every service, and propagate the sampling decision — otherwise a kept child can lose its dropped parent.",
		evaluate: ({ warehouse }) => {
			const traces = warehouse?.traceCompleteness
			if (!traces) return PASS
			const sampled = Arr.map(
				Arr.filter(
					traces.orphans,
					(row) =>
						row.orphanCount > 0 &&
						row.childCount >= TRACE_MIN_SAMPLE &&
						Num.divideUnsafe(row.sampledOrphanCount, row.orphanCount) > SAMPLING_EXPLAINS_RATIO,
				),
				(row) => ({
					kind: "service" as const,
					name: row.serviceName,
					note: `${percent(row.sampledOrphanCount, row.orphanCount)} of its incomplete traces were sampling-marked`,
				}),
			)
			return sampled.length === 0
				? PASS
				: fail(
						`${plural(sampled.length, "service")} ${conj(sampled.length, "receives", "receive")} spans whose parent was dropped by sampling. Nothing is broken, but those traces are partial — services that disagree about sampling ratios produce exactly this.`,
						sampled,
					)
		},
	},
	{
		id: "TRC-04",
		category: "traces",
		title: "Inbound requests start their own traces",
		severity: "info",
		needsWarehouse: true,
		fixHint:
			"On a public endpoint, start a new trace for each inbound request and keep the caller's context as a span link instead of its parent, so the trace has a root you own. If the callers are yours, instrument and export them instead. Continuing the caller's trace is fine when deliberate; nothing is lost either way.",
		evaluate: ({ warehouse }) => {
			const traces = warehouse?.traceCompleteness
			if (!traces) return PASS
			const routes = Arr.groupBy(traces.inboundRoutes, (row) => row.serviceName)
			const rootless = new Map(
				Arr.map(traces.rootless, (row) => [row.entryService, row.externalParentCount] as const),
			)
			const orphans = new Map(
				Arr.map(traces.orphans, (row) => [row.serviceName, row.externalParentCount] as const),
			)
			// Entry spans whose parent did arrive: instrumented services call this one too.
			const inOrgCallers = new Set(
				Arr.map(
					Arr.filter(traces.orphans, (row) => row.childCount > row.orphanCount),
					(row) => row.serviceName,
				),
			)
			const services = Arr.dedupe([...rootless.keys(), ...orphans.keys()])
			const modulus = traces.traceSampleModulus
			const sampleNote = modulus > 1 ? ` in a 1-in-${modulus} sample` : ""
			const external = Arr.filterMap(services, (serviceName) => {
				const traceCount = rootless.get(serviceName) ?? 0
				const spanCount = orphans.get(serviceName) ?? 0
				if (traceCount === 0 && spanCount === 0) return Result.failVoid
				const top = Arr.take(routes[serviceName] ?? [], INBOUND_ROUTE_LIMIT)
				const via = Arr.isReadonlyArrayNonEmpty(top)
					? `, mostly via ${Arr.join(
							Arr.map(top, (row) =>
								row.route === ""
									? "an unrouted request"
									: `\`${quoteSafely(Str.replace(/[?#].*$/, "")(row.route))}\``,
							),
							", ",
						)}`
					: ""
				const counted =
					traceCount > 0
						? `${plural(traceCount, "trace")} started by an outside caller`
						: `${plural(spanCount, "inbound span")} continuing an outside caller's trace`
				return Result.succeed({
					// The count the note shows, so a service is named on the evidence it is described by.
					weight: traceCount > 0 ? traceCount : spanCount,
					entity: {
						kind: "service" as const,
						name: serviceName,
						note: `${counted}${sampleNote}${via}${
							inOrgCallers.has(serviceName)
								? "; your instrumented services call it too, so the missing caller may be one of yours"
								: ""
						}`,
					},
				})
			})
			const total = Arr.reduce(external, 0, (sum, row) => Num.sum(sum, row.weight))
			// A service with one or two such traces is an anecdote; only repeated evidence is named.
			const named = Arr.filter(external, (row) => row.weight >= TRACE_NAMED_MIN_HITS)
			if (total < ROOTLESS_MIN_TRACES || named.length === 0) return PASS
			const sorted = Arr.map(
				Arr.sort(
					named,
					Order.mapInput(Order.flip(Order.Number), (row: (typeof external)[number]) => row.weight),
				),
				(row) => row.entity,
			)
			const unnamed = Num.subtract(external.length, named.length)
			const others =
				unnamed === 0
					? ""
					: ` ${plural(unnamed, "other service")} ${conj(unnamed, "sees", "see")} fewer than ${TRACE_NAMED_MIN_HITS} such traces${conj(unnamed, "", " each")}.`
			return fail(
				`${plural(sorted.length, "service")} ${conj(sorted.length, "receives", "receive")} requests that carry a \`traceparent\` from outside what Maple received: either an outside client (a public API or MCP client) or an upstream service of yours that is not exporting spans. Those traces have no root here, so they are left out of TRC-01 and TRC-02.${others}`,
				sorted,
			)
		},
	},
]
