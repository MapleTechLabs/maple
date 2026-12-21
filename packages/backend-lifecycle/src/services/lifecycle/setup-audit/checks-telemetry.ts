import { Number as Num, Option, Order, Result, Array as Arr, Record as Rec, String as Str } from "effect"
import type { AuditAffectedEntity } from "@maple/domain/setup-audit"
import { canonicalDbSystem, HYPERDRIVE_DB_NAMESPACE } from "@maple/domain/tinybird/db-query-shape-sql"
import type { AuditCheck, AuditMetricLabelSeries, AuditServiceOrigin, AuditServiceUsage } from "./types"
import { PASS, conj, fail, keysForScope, percent, plural, quoteSafely, serviceList } from "./helpers"
import {
	METRIC_LABEL_CARDINALITY_LIMIT,
	classifyLogCorrelation,
	inventedKeyNote,
	inventedResourceKeys,
	isMapleWrittenKey,
	isNameVariant,
	looksSensitive,
	serviceOrigin,
} from "./classifiers"

/** Share of a service's spans that must lack an environment before it is worth reporting. */
const MISSING_ENV_RATIO = 0.5
/** Raw span names per ID-free template at which IDs are in the names. */
const SPAN_NAME_ID_RATIO = 2
/** Below this many distinct names, IDs in a few of them are not worth a finding. */
const SPAN_NAME_ID_MIN_RAW = 100
/** Distinct ID-free span names per service above which operation grouping stops being useful. */
const SPAN_NAME_TEMPLATE_LIMIT = 2_000
/** Share of a service's database calls that may lack a namespace before the node loses its identity. */
const DB_NAMESPACE_MISSING_RATIO = 0.5
/** Org-wide log volume above which having no structured log attributes is a real finding. */
const UNSTRUCTURED_LOG_MIN_VOLUME = 1_000
/** Distinct log-scope attribute keys below which logging is effectively unstructured. */
const UNSTRUCTURED_LOG_KEY_LIMIT = 3

/** A hostname or IPv4 address: what the map shows when only `server.address` named the database. */
const HOST_LIKE = /^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}|(?:[a-z0-9-]+\.){2,}[a-z]{2,})$/i

/** A database node with no real name: empty, the Hyperdrive sentinel, or a bare host fallback. */
const namelessDbNamespace = (namespace: string): boolean =>
	namespace === "" || namespace === HYPERDRIVE_DB_NAMESPACE || HOST_LIKE.test(namespace)

const STANDARD_SEVERITIES = new Set(["TRACE", "DEBUG", "INFO", "WARN", "WARNING", "ERROR", "FATAL"])

/**
 * Reports the services that set none of `keys` on their resource. Only services of the given
 * origins are judged; without per-service rows it falls back to "no resource in the org has the key".
 */
const resourceKeyCheck = (
	id: string,
	title: string,
	keys: ReadonlyArray<string>,
	detail: { readonly org: string; readonly services: (count: number) => string },
	fixHint: string,
	origins: ReadonlySet<AuditServiceOrigin> = new Set(["app", "client"]),
): AuditCheck => ({
	id,
	category: "attributes",
	title,
	severity: "warn",
	needsWarehouse: true,
	fixHint,
	evaluate: ({ warehouse }) => {
		if (!warehouse) return PASS
		const present = keysForScope(warehouse, "resource")
		const perService = warehouse.serviceResourceKeys
		// No rows (metrics-only org, no entry span in the window) judges nothing, so fall back too.
		if (perService === undefined || perService.length === 0)
			return Arr.some(keys, (key) => present.has(key)) ? PASS : fail(detail.org)
		const origin = serviceOrigin(warehouse)
		const missing = Arr.map(
			Arr.filter(
				perService,
				(service) =>
					origins.has(origin(service.serviceName)) &&
					!Arr.some(keys, (key) => service.keys.includes(key)),
			),
			(service) => ({
				kind: "service" as const,
				name: service.serviceName,
				note: `no \`${Arr.join(keys, "` or `")}\` on its resource`,
			}),
		)
		return missing.length === 0 ? PASS : fail(detail.services(missing.length), missing)
	},
})

export const ingestCoverageChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "RES-01",
		category: "ingestion",
		title: "Every service sets service.name",
		severity: "critical",
		needsWarehouse: true,
		fixHint:
			"Set `service.name` explicitly on the OTel resource in each service's bootstrap — the SDK default is not a usable identity.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			// Both failure modes of an unset resource: the SDK's synthetic default, and an empty
			// string where the attribute was omitted entirely.
			const unknown = Arr.map(
				Arr.filter(
					warehouse.serviceUsage,
					(service) =>
						service.serviceName === "" || Str.startsWith("unknown_service")(service.serviceName),
				),
				(service) => ({
					kind: "service" as const,
					name: service.serviceName === "" ? "(no service.name)" : service.serviceName,
					note: `${service.traceCount} traces, ${service.logCount} logs`,
				}),
			)
			return unknown.length === 0
				? PASS
				: fail(
						"Telemetry is arriving with no usable `service.name` — either the SDK's synthetic `unknown_service` default or an empty value. It is invisible to the services list, the service map and any alert scoped by service.",
						unknown,
					)
		},
	},
	{
		id: "ING-01",
		category: "ingestion",
		title: "Service names agree across signals",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Share one resource (and therefore one `service.name`) between the tracer and the logger in each service.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			// Logs-only, deliberately NOT metrics-only: scraped exporters, cloud-platform collectors
			// and synthetic checks all legitimately ship metrics under a name that never traces. A
			// logs-only name is only a split when a traced service carries nearly the same name;
			// otherwise it is a service that logs without a tracer, which is not this check's finding.
			// Unnamed services are RES-01's finding, not a mismatch.
			const traced = Arr.filter(
				warehouse.serviceUsage,
				(service) => service.traceCount > 0 && service.serviceName !== "",
			)
			const split = Arr.flatMap(
				Arr.filter(
					warehouse.serviceUsage,
					(service) =>
						service.traceCount === 0 && service.logCount > 0 && service.serviceName !== "",
				),
				(service: AuditServiceUsage): Array<AuditAffectedEntity> => {
					const twin = Arr.findFirst(traced, (candidate) =>
						isNameVariant(service.serviceName, candidate.serviceName),
					)
					return Option.isNone(twin)
						? []
						: [
								{
									kind: "service" as const,
									name: service.serviceName,
									note: `logs only; traces arrive as "${twin.value.serviceName}"`,
								},
							]
				},
			)
			return split.length === 0
				? PASS
				: fail(
						`${plural(split.length, "service")} ${conj(split.length, "sends", "send")} logs under a different \`service.name\` than ${conj(split.length, "its", "their")} traces, so one service shows up as two and jumping between its traces and logs finds nothing.`,
						split,
					)
		},
	},
	{
		id: "LOG-01",
		category: "ingestion",
		title: "Traced services also ship logs",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"The service's logger is not exporting to Maple: attach an OTLP log exporter or bridge to the logger it already uses (on Cloudflare Workers, enable the OTLP logs exporter in your telemetry layer next to the trace exporter). Stdout-only logging never reaches Maple.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			// Gated on the org logging at all: a traces-only setup is a legitimate choice, an
			// inconsistent one is the finding.
			if (!Arr.some(warehouse.serviceUsage, (service) => service.logCount > 0)) return PASS
			// Browsers, mobile apps and CLIs rarely ship logs by design; preview deploys come and go.
			const origin = serviceOrigin(warehouse)
			const silent = Arr.map(
				Arr.filter(
					warehouse.serviceUsage,
					(service) =>
						service.traceCount > 0 &&
						service.logCount === 0 &&
						origin(service.serviceName) === "app",
				),
				(service) => ({
					kind: "service" as const,
					name: service.serviceName,
					note: "traces only",
				}),
			)
			return silent.length === 0
				? PASS
				: fail(
						`${plural(silent.length, "service")} ${conj(silent.length, "sends", "send")} traces but no logs, while the rest of the org logs normally. Jumping from a trace to its logs will dead-end there.`,
						silent,
					)
		},
	},
	{
		id: "LOG-02",
		category: "ingestion",
		title: "Logs carry trace context",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"The log bridge is not on the path the app logs through. Attach it to the logger the code actually calls, inside the active span's context.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const { bridgeless, outside } = classifyLogCorrelation(warehouse)
			const bridgelessEntities = Arr.map(bridgeless, (row) => ({
				kind: "service" as const,
				name: row.serviceName,
				note: `${percent(row.uncorrelatedCount, row.logCount)} of logs have no trace_id${
					row.uncorrelatedErrorCount > 0
						? `, including ${row.uncorrelatedErrorCount} error-level`
						: ""
				}`,
			}))
			const outsideEntities = Arr.map(outside, (row) => {
				const message = quoteSafely(row.topUncorrelatedMessage ?? "")
				return {
					kind: "service" as const,
					name: row.serviceName,
					note: `${percent(row.uncorrelatedCount, row.logCount)} of logs are emitted outside any span${
						message === "" ? "" : `, mostly: "${message}"`
					}`,
				}
			})
			if (bridgeless.length > 0) {
				return fail(
					`${plural(bridgeless.length, "service")} ${conj(bridgeless.length, "emits", "emit")} logs with no trace context despite being traced (last ${warehouse.logCorrelationHours}h). Trace↔log correlation is unavailable for them.`,
					[...bridgelessEntities, ...outsideEntities],
				)
			}
			if (outside.length === 0) return PASS
			return {
				...fail(
					`${plural(outside.length, "service")} ${conj(outside.length, "logs", "log")} mostly outside any span (last ${warehouse.logCorrelationHours}h). The bridge works, since some logs carry trace context, but those lines cannot be reached from a trace.`,
					outsideEntities,
				),
				severity: "info",
				fixHint:
					"Usually startup, config or background-loop logs written before any span starts. Emit them inside a span if you want them on a trace; a one-off startup line is fine to leave.",
			}
		},
	},
	{
		id: "LOG-03",
		category: "ingestion",
		title: "Logs are structured",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Pass fields as log attributes (`order_id`, `user_id`) instead of interpolating them into the message string.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const totalLogs = Arr.reduce(warehouse.serviceUsage, 0, (sum, service) =>
				Num.sum(sum, service.logCount),
			)
			if (totalLogs < UNSTRUCTURED_LOG_MIN_VOLUME) return PASS
			const logKeys = keysForScope(warehouse, "log").size
			return logKeys >= UNSTRUCTURED_LOG_KEY_LIMIT
				? PASS
				: fail(
						`${totalLogs.toLocaleString("en-US")} log records arrived carrying ${plural(logKeys, "distinct attribute key")}. Attribute chips, filtering and pattern mining all read those keys.`,
					)
		},
	},
	{
		id: "LOG-04",
		category: "ingestion",
		title: "Log severities use the standard levels",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Map your logger's levels onto TRACE/DEBUG/INFO/WARN/ERROR/FATAL in the OTLP bridge, or at least set a SeverityNumber. Severity drives row coloring and the error banner.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			// A text that always arrives with a valid SeverityNumber carries its level there, and is usually
			// the platform's choice (`log` from Workers console.log), with nothing for the user to remap.
			const numbered = new Set(
				Arr.flatMap(warehouse.logCorrelation, (row) => {
					const without = new Set(row.unnumberedOddSeverities ?? [])
					return Arr.map(
						Arr.filter(row.numberedOddSeverities ?? [], (text) => !without.has(text)),
						(text) => `${row.serviceName}\x00${text}`,
					)
				}),
			)
			const offenders = Arr.map(
				Arr.filter(warehouse.logSeverity, (row) => {
					const text = Str.toUpperCase(Str.trim(row.severityText))
					if (text === "" || numbered.has(`${row.serviceName}\x00${row.severityText}`)) return false
					// OTel allows a numeric suffix within a level, e.g. `DEBUG3`.
					return !STANDARD_SEVERITIES.has(Str.replace(/\d+$/, "")(text))
				}),
				(row) => ({
					kind: "service" as const,
					name: row.serviceName,
					note: `severity "${row.severityText}" (${row.logCount} records)`,
				}),
			)
			return offenders.length === 0
				? PASS
				: fail(
						`${plural(offenders.length, "non-standard severity value")} in use. Maple colors rows and raises the error banner from the standard levels only.`,
						offenders,
					)
		},
	},
]

/** Source linking and per-deploy revisions serve server code; a browser or app build reports its version (RES-02) instead. */
const SERVER_SERVICES: ReadonlySet<AuditServiceOrigin> = new Set(["app"])

export const attributeQualityChecks: ReadonlyArray<AuditCheck> = [
	resourceKeyCheck(
		"RES-02",
		"Services report their version",
		["service.version"],
		{
			org: "No `service.version` on any resource. Per-version slices on service overview are empty, so a regression cannot be tied to a release.",
			services: (count) =>
				`${plural(count, "service")} ${conj(count, "reports", "report")} no \`service.version\`, so per-version slices are empty for ${conj(count, "it", "them")} and a regression cannot be tied to a release.`,
		},
		"Set `service.version` on the OTel resource from your build's release or short commit SHA.",
	),
	resourceKeyCheck(
		"RES-04",
		"Telemetry links back to source",
		["vcs.repository.url.full"],
		{
			org: "No `vcs.repository.url.full` on any resource, so Maple cannot link a service back to its repository for source context in error debugging.",
			services: (count) =>
				`${plural(count, "service")} ${conj(count, "sets", "set")} no \`vcs.repository.url.full\`, so Maple cannot link ${conj(count, "it", "them")} back to a repository for source context in error debugging.`,
		},
		"Set `vcs.repository.url.full` to the canonical https repo URL — not an SSH remote, not a local path.",
		SERVER_SERVICES,
	),
	resourceKeyCheck(
		"RES-05",
		"Deploys are identifiable",
		["vcs.ref.head.revision"],
		{
			org: "No commit revision on any resource. Release markers and per-deploy comparisons have nothing to anchor to.",
			services: (count) =>
				`${plural(count, "service")} ${conj(count, "sets", "set")} no commit revision, so release markers and per-deploy comparisons have nothing to anchor to for ${conj(count, "it", "them")}.`,
		},
		"Set `vcs.ref.head.revision` best-effort from the build environment (`VERCEL_GIT_COMMIT_SHA`, `GITHUB_SHA`, …). Never shell out to git at runtime.",
		SERVER_SERVICES,
	),
	{
		id: "RES-06",
		category: "attributes",
		title: "No invented resource keys alongside the semconv ones",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Rename each key to the semantic-convention key named on it. Invented keys are stored faithfully but no Maple feature reads them.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const invented = Arr.map(inventedResourceKeys(warehouse.attributeKeys), (key) => {
				const emitters = Arr.filter(warehouse.resourceKeyServices, (row) => row.key === key)
				const services = Arr.dedupe(Arr.map(emitters, (row) => row.serviceName))
				const duplicates = Arr.filterMap(emitters, (row) =>
					row.duplicateOf === undefined
						? Result.failVoid
						: Result.succeed({ serviceName: row.serviceName, duplicateOf: row.duplicateOf }),
				)
				// Samples arrive busiest first.
				const sample = Option.getOrUndefined(
					Arr.findFirst(warehouse.resourceKeySamples, (row) => row.key === key),
				)?.value
				return {
					kind: "attribute_key" as const,
					name: key,
					note: inventedKeyNote(key, services, duplicates, sample),
					duplicated: duplicates.length > 0,
					// Every emitter already sends the semconv key with this value.
					pureDuplicateOf: Arr.every(services, (service) =>
						Arr.some(duplicates, (row) => row.serviceName === service),
					)
						? duplicates[0]?.duplicateOf
						: undefined,
				}
			})
			if (invented.length === 0) return PASS
			const anyDuplicate = Arr.some(invented, (row) => row.duplicated)
			const entities = Arr.map(invented, ({ duplicated: _d, pureDuplicateOf: _p, ...entity }) => entity)
			const [only] = invented
			// Nothing is missing when every key repeats a semconv key: only noise, so advisory.
			if (Arr.every(invented, (row) => row.pureDuplicateOf !== undefined)) {
				return {
					...fail(
						invented.length === 1 && only !== undefined
							? `\`${only.name}\` already arrives as \`${only.pureDuplicateOf}\` with the same value; the extra key only adds noise.`
							: `${invented.length} resource attributes already arrive under their semantic-convention keys with the same values; the extra keys only add noise.`,
						entities,
					),
					severity: "info",
					fixHint:
						"Remove each key: the service already sends the semantic-convention key with the same value.",
				}
			}
			return {
				...fail(
					`${plural(invented.length, "resource attribute")} ${conj(invented.length, "duplicates", "duplicate")} a semantic-convention key under a name nothing reads. The data arrives, but environment filtering, release tracking and source linking stay empty.`,
					entities,
				),
				...(anyDuplicate
					? {
							fixHint:
								"Remove a key that only repeats a semantic-convention key the service already sends with the same value; rename the rest to the key named on each.",
						}
					: undefined),
			}
		},
	},
	{
		id: "RES-03",
		category: "attributes",
		title: "Spans carry a deployment environment",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Set `deployment.environment.name` (Maple also accepts the legacy `deployment.environment`) on the resource in each service's bootstrap.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const missing = Arr.map(
				Arr.filter(
					warehouse.spanShape,
					(service) =>
						service.spanCount > 0 &&
						Num.divideUnsafe(service.noEnvCount, service.spanCount) > MISSING_ENV_RATIO,
				),
				(service) => ({
					kind: "service" as const,
					name: service.serviceName,
					note: `${percent(service.noEnvCount, service.spanCount)} of spans have no environment`,
				}),
			)
			return missing.length === 0
				? PASS
				: fail(
						`${plural(missing.length, "service")} ${conj(missing.length, "sends", "send")} most of ${conj(missing.length, "its", "their")} spans with no deployment environment, so environment filtering silently drops them.`,
						missing,
					)
		},
	},
	{
		id: "NAME-02",
		category: "attributes",
		title: "Span names are low-cardinality",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Use `domain.verb` span names (`order.process`) and move IDs and URLs into attributes — never into the name.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const fmt = (count: number) => count.toLocaleString("en-US")
			const templates = warehouse.spanNameTemplates
			// Without the template read only the raw count is known; judge it against the template limit.
			const exploded =
				templates === undefined
					? Arr.map(
							Arr.filter(
								warehouse.spanShape,
								(service) => service.spanNameCount > SPAN_NAME_TEMPLATE_LIMIT,
							),
							(service) => ({
								kind: "service" as const,
								name: service.serviceName,
								note: `${fmt(service.spanNameCount)} distinct span names`,
							}),
						)
					: Arr.filterMap(templates, (service) => {
							const idsInNames =
								service.rawNameCount > SPAN_NAME_ID_MIN_RAW &&
								service.rawNameCount >=
									Num.multiply(SPAN_NAME_ID_RATIO, service.templateCount)
							if (!idsInNames && service.templateCount <= SPAN_NAME_TEMPLATE_LIMIT) {
								return Result.failVoid
							}
							const examples =
								idsInNames && service.topTemplateNameCount > 1
									? `; e.g. ${Arr.join(
											Arr.map(service.exampleNames, (name) => `"${quoteSafely(name)}"`),
											", ",
										)}`
									: ""
							return Result.succeed({
								kind: "service" as const,
								name: service.serviceName,
								note: idsInNames
									? `${fmt(service.rawNameCount)} distinct span names but only ${fmt(service.templateCount)} once IDs are removed${examples}`
									: `${fmt(service.templateCount)} distinct span names even with IDs removed`,
							})
						})
			return exploded.length === 0
				? PASS
				: fail(
						`${plural(exploded.length, "service")} ${conj(exploded.length, "emits", "emit")} span names that carry IDs or URLs, or more distinct operations than grouping can use. Operation grouping and top-operations become unusable.`,
						exploded,
					)
		},
	},
	{
		id: "NAME-03",
		category: "attributes",
		title: "The maple_* namespace is left alone",
		severity: "warn",
		needsWarehouse: true,
		fixHint: "Rename these to your own namespace — `maple_*` is reserved and hidden from the UI.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const reserved = Arr.map(
				Arr.filter(
					warehouse.attributeKeys,
					(row) =>
						row.scope !== "resource" &&
						Str.startsWith("maple_")(Str.toLowerCase(row.key)) &&
						!isMapleWrittenKey(row.key),
				),
				(row) => ({ kind: "attribute_key" as const, name: row.key, note: row.scope }),
			)
			return reserved.length === 0
				? PASS
				: fail(
						`${plural(reserved.length, "attribute")} ${conj(reserved.length, "uses", "use")} the reserved \`maple_*\` namespace and ${conj(reserved.length, "is", "are")} hidden from the UI — the data is stored but you cannot see it.`,
						reserved,
					)
		},
	},
	{
		id: "PII-01",
		category: "attributes",
		title: "No secrets in attribute names",
		severity: "critical",
		needsWarehouse: true,
		fixHint:
			"Stop emitting the key at its source and rotate any credential already sent: telemetry is retained and visible across the workspace. Meanwhile an ingest rule that removes the key strips it from new data.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const emitters = warehouse.sensitiveKeyEmitters ?? []
			const sensitive = Arr.map(
				Arr.filter(warehouse.attributeKeys, (row) => looksSensitive(row.key)),
				(row) => {
					const sources = Arr.filter(emitters, (emitter) => emitter.key === row.key)
					const services = Arr.dedupe(Arr.map(sources, (emitter) => emitter.serviceName))
					const spans = Arr.dedupe(
						Arr.map(Arr.take(sources, 2), (emitter) => `"${quoteSafely(emitter.spanName)}"`),
					)
					return {
						kind: "attribute_key" as const,
						name: row.key,
						note: Arr.isReadonlyArrayNonEmpty(services)
							? `${row.scope}; sent by ${serviceList(services)} on ${Arr.join(spans, ", ")}`
							: row.scope,
					}
				},
			)
			return sensitive.length === 0
				? PASS
				: fail(
						`${plural(sensitive.length, "attribute key")} ${conj(sensitive.length, "is", "are")} named as though ${conj(sensitive.length, "it carries", "they carry")} a credential. Only the key names were inspected — check the values before assuming this is a false positive.`,
						sensitive,
					)
		},
	},
	{
		id: "MET-01",
		category: "attributes",
		title: "Metric labels are low-cardinality",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Drop unbounded IDs (user, order, request, raw URL) from metric labels — put them on spans instead, where cardinality is free.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const fmt = (count: number) => count.toLocaleString("en-US")
			const series = warehouse.metricLabelSeries
			const measured = new Set(warehouse.metricLabelsMeasured ?? [])
			// The rollup counts a label's values across every metric; the per-metric read confirms it.
			// A flagged label that read never saw (past its key cap, or it failed) stays on the rollup.
			const fromRollup = Arr.map(
				Arr.filter(
					warehouse.metricLabels,
					(label) =>
						label.valueCardinality > METRIC_LABEL_CARDINALITY_LIMIT &&
						(series === undefined || !measured.has(label.attributeKey)),
				),
				(label) => ({
					kind: "attribute_key" as const,
					name: label.attributeKey,
					note: `~${fmt(label.valueCardinality)} distinct values across all metrics${
						series === undefined ? "" : " (org-wide, not confirmed per metric)"
					}`,
				}),
			)
			const confirmed =
				series === undefined
					? []
					: Arr.map(
							Rec.toEntries(
								Arr.groupBy(
									Arr.filter(
										series,
										(row) => row.valueCardinality > METRIC_LABEL_CARDINALITY_LIMIT,
									),
									(row) => row.attributeKey,
								),
							),
							([attributeKey, rows]) => {
								const busiest = Arr.sort(
									rows,
									Order.mapInput(
										Order.flip(Order.Number),
										(row: AuditMetricLabelSeries) => row.valueCardinality,
									),
								)
								return {
									kind: "attribute_key" as const,
									name: attributeKey,
									note: `${Arr.join(
										Arr.map(
											Arr.take(busiest, 3),
											(row) =>
												`~${fmt(row.valueCardinality)} values on \`${row.metricName}\` (${row.serviceName})`,
										),
										", ",
									)}${busiest.length > 3 ? ` and ${Num.subtract(busiest.length, 3)} more metrics` : ""}`,
								}
							},
						)
			const exploded = [...confirmed, ...fromRollup]
			return exploded.length === 0
				? PASS
				: fail(
						`${plural(exploded.length, "metric label")} ${conj(exploded.length, "has", "have")} very high cardinality, which multiplies stored series and slows every metrics query. Counter metrics only — gauges and histograms are not covered by this check.`,
						exploded,
					)
		},
	},
]

/** Why a database node lacks its name, in the order MAP-02 lists them. */
type DbIdentityCause = "hyperdrive" | "missing" | "split"
const DB_IDENTITY_CAUSES: ReadonlyArray<DbIdentityCause> = ["hyperdrive", "missing", "split"]

/**
 * Databases reached over an HTTP API, where the host names the deployment (Tinybird's region).
 * Held under the current system name, which is what the audit read returns (`aws.dynamodb`).
 */
const HTTP_API_DB_SYSTEMS: ReadonlySet<string> = new Set(
	Arr.map(["tinybird", "bigquery", "dynamodb"], canonicalDbSystem),
)

const MAP_02_GENERIC_HINT =
	"Set `db.namespace` to the logical database name on database client spans. Without it the map falls back to `db.name`, then to `server.address` (a hostname)."

export const serviceMapChecks: ReadonlyArray<AuditCheck> = [
	{
		id: "STAT-01",
		category: "traces",
		title: "Span status and kind use the values Maple stores",
		severity: "critical",
		needsWarehouse: true,
		fixHint:
			"Set status through the SDK's status API rather than hand-stamping a string — error analytics match `Error` exactly, so wrong casing yields zero errors.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const offenders = Arr.map(
				Arr.filter(
					warehouse.spanShape,
					(service) => service.badStatusCodes.length > 0 || service.badSpanKinds.length > 0,
				),
				(service) => ({
					kind: "service" as const,
					name: service.serviceName,
					note: Arr.join(
						[
							...Arr.map(service.badStatusCodes, (value) => `status "${value}"`),
							...Arr.map(service.badSpanKinds, (value) => `kind "${value}"`),
						],
						", ",
					),
				}),
			)
			return offenders.length === 0
				? PASS
				: fail(
						`${plural(offenders.length, "service")} ${conj(offenders.length, "emits", "emit")} span status or kind values Maple does not recognize. Those spans are invisible to error rate, the service map and every alert that filters on them.`,
						offenders,
					)
		},
	},
	{
		id: "STAT-02",
		category: "traces",
		title: "Failures are recorded on the span, not just logged",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"On failure paths set Error status and record the exception before rethrowing — a span that swallows the error stays `Unset` and hides it.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const errorLogsByService = new Map<string, number>()
			for (const row of warehouse.logSeverity) {
				const text = Str.replace(/\d+$/, "")(Str.toUpperCase(Str.trim(row.severityText)))
				if (text !== "ERROR" && text !== "FATAL") continue
				errorLogsByService.set(
					row.serviceName,
					Num.sum(errorLogsByService.get(row.serviceName) ?? 0, row.logCount),
				)
			}
			const swallowed = Arr.map(
				Arr.filter(
					warehouse.spanShape,
					(service) =>
						service.spanCount > 0 &&
						service.errorCount === 0 &&
						(errorLogsByService.get(service.serviceName) ?? 0) > 0,
				),
				(service) => ({
					kind: "service" as const,
					name: service.serviceName,
					note: `${errorLogsByService.get(service.serviceName)} error logs, no error spans`,
				}),
			)
			return swallowed.length === 0
				? PASS
				: fail(
						`${plural(swallowed.length, "service")} ${conj(swallowed.length, "logs", "log")} errors but never ${conj(swallowed.length, "marks", "mark")} a span as failed, so ${conj(swallowed.length, "its", "their")} error rate reads as zero and ${conj(swallowed.length, "its", "their")} failures never open an issue.`,
						swallowed,
					)
		},
	},
	{
		id: "STAT-04",
		category: "traces",
		title: "Inbound work produces Server or Consumer spans",
		severity: "info",
		needsWarehouse: true,
		fixHint:
			"Expected for cron jobs and workers with no inbound traffic. If the service handles requests or queue messages, register the HTTP-server or queue-consumer instrumentation, or give the span that receives the work kind Server (requests) or Consumer (queue messages).",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			// Browsers, mobile apps and CLIs start traces on the device; they have no inbound work.
			const origin = serviceOrigin(warehouse)
			const noEntry = Arr.map(
				Arr.filter(
					warehouse.spanShape,
					(service) =>
						service.spanCount > 0 &&
						service.serverCount === 0 &&
						service.consumerCount === 0 &&
						origin(service.serviceName) !== "client",
				),
				(service) => ({
					kind: "service" as const,
					name: service.serviceName,
					note:
						service.rootSpanName === undefined
							? "no Server or Consumer spans"
							: `traces start at "${quoteSafely(service.rootSpanName)}" (${service.rootSpanKind ?? "Internal"}), not a Server or Consumer span`,
				}),
			)
			return noEntry.length === 0
				? PASS
				: fail(
						`${plural(noEntry.length, "service")} ${conj(noEntry.length, "emits", "emit")} no entry-point spans. If they serve requests or consume a queue, that instrumentation is not registered or the receiving span has the wrong kind, and route views, throughput attribution and Apdex stay empty for them.`,
						noEntry,
					)
		},
	},
	{
		id: "MAP-02",
		category: "traces",
		title: "Database calls identify their database",
		severity: "warn",
		needsWarehouse: true,
		fixHint: MAP_02_GENERIC_HINT,
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			const fmt = (count: number) => count.toLocaleString("en-US")
			const dependencies = Rec.values(
				Arr.groupBy(warehouse.dbEdges, (edge) => `${edge.serviceName}\x00${edge.dbSystem}`),
			)
			const findings = Arr.filterMap(dependencies, (edges) => {
				const first = Arr.headNonEmpty(edges)
				const system = first.dbSystem
				// An HTTP-API warehouse's host (its region) is its identity, so a host node is correct.
				const nameless = (edge: (typeof edges)[number]) =>
					namelessDbNamespace(edge.dbNamespace) &&
					!(HTTP_API_DB_SYSTEMS.has(system) && HOST_LIKE.test(edge.dbNamespace))
				const total = Arr.reduce(edges, 0, (sum, edge) => Num.sum(sum, edge.callCount))
				const unnamed = Arr.filter(edges, nameless)
				const unnamedCalls = Arr.reduce(unnamed, 0, (sum, edge) => Num.sum(sum, edge.callCount))
				if (total === 0 || Num.divideUnsafe(unnamedCalls, total) <= DB_NAMESPACE_MISSING_RATIO)
					return Result.failVoid
				const named = Arr.filter(edges, (edge) => !nameless(edge))
				const cause: DbIdentityCause = Arr.isReadonlyArrayNonEmpty(named)
					? "split"
					: Arr.every(unnamed, (edge) => edge.dbNamespace === HYPERDRIVE_DB_NAMESPACE)
						? "hyperdrive"
						: "missing"
				const hosts = Arr.filter(unnamed, (edge) => HOST_LIKE.test(edge.dbNamespace))
				const note =
					cause === "split"
						? `${system} split across nodes: ${fmt(unnamedCalls)} calls unnamed; ${Arr.join(
								Arr.map(named, (edge) => `${fmt(edge.callCount)} as \`${edge.dbNamespace}\``),
								", ",
							)}`
						: cause === "hyperdrive"
							? `${system}: namespace is an opaque Hyperdrive id`
							: Arr.isReadonlyArrayNonEmpty(hosts)
								? `${system} node named after the host \`${Arr.headNonEmpty(hosts).dbNamespace}\``
								: `${system} calls carry no \`db.namespace\``
				return Result.succeed({
					cause,
					calls: unnamedCalls,
					entity: { kind: "service" as const, name: first.serviceName, note },
				})
			})
			if (findings.length === 0) return PASS
			// One row per cause, busiest first, so services sharing a cause read as one group.
			const ordered = Arr.sort(
				findings,
				Order.combine(
					Order.mapInput(Order.Number, (row: (typeof findings)[number]) =>
						DB_IDENTITY_CAUSES.indexOf(row.cause),
					),
					Order.mapInput(Order.flip(Order.Number), (row: (typeof findings)[number]) => row.calls),
				),
			)
			const count = (cause: DbIdentityCause) =>
				Arr.filter(findings, (row) => row.cause === cause).length
			const hyperdrive = count("hyperdrive")
			const missing = count("missing")
			const split = count("split")
			const clauses = [
				...(hyperdrive > 0
					? [
							`${plural(hyperdrive, "service")} ${conj(hyperdrive, "connects", "connect")} through Cloudflare Hyperdrive, which reports the binding's opaque id as the database, so every binding collapses into one \`hyperdrive\` node`,
						]
					: []),
				...(missing > 0
					? [
							`${plural(missing, "database dependency", "database dependencies")} ${conj(missing, "arrives", "arrive")} with no database name, so ${conj(missing, "its", "their")} node is named after a host or left blank`,
						]
					: []),
				...(split > 0
					? [
							`${plural(split, "database dependency", "database dependencies")} ${conj(split, "is", "are")} split between a named and an unnamed node`,
						]
					: []),
			]
			const hyperdriveHint =
				"Through Hyperdrive the driver only sees the binding's opaque id, so set it explicitly from your connection config."
			const hints =
				Num.sum(missing, split) > 0
					? [MAP_02_GENERIC_HINT, ...(hyperdrive > 0 ? [hyperdriveHint] : [])]
					: [
							"Set `db.namespace` on database client spans to the logical database name.",
							hyperdriveHint,
						]
			// With several causes, a count summary leads so clipping keeps every cause named.
			const causeLabels = {
				hyperdrive: "behind Cloudflare Hyperdrive",
				missing: "with no name",
				split: "split across nodes",
			} satisfies Record<DbIdentityCause, string>
			const present = Arr.filter(DB_IDENTITY_CAUSES, (cause) => count(cause) > 0)
			const summary =
				present.length > 1
					? `${plural(findings.length, "database dependency", "database dependencies")} lack a usable name (${Arr.join(
							Arr.map(present, (cause) => `${count(cause)} ${causeLabels[cause]}`),
							", ",
						)}). `
					: ""
			// One row per cause first, so no cause hides behind "+N more".
			const leads = Arr.flatMap(present, (cause) =>
				Arr.fromOption(Arr.findFirst(ordered, (row) => row.cause === cause)),
			)
			const affected = [...leads, ...Arr.filter(ordered, (row) => !leads.includes(row))]
			return {
				...fail(
					`${summary}${Arr.join(clauses, "; ")}.`,
					Arr.map(affected, (row) => row.entity),
				),
				fixHint: Arr.join(hints, " "),
			}
		},
	},
	{
		id: "MAP-03",
		category: "traces",
		title: "Dependencies are spelled consistently",
		severity: "warn",
		needsWarehouse: true,
		fixHint:
			"Pick one canonical spelling per dependency and use it in every service — Maple treats the strings as distinct nodes.",
		evaluate: ({ warehouse }) => {
			if (!warehouse) return PASS
			// Group by (key, casefolded value); more than one raw spelling in a group is a collision.
			const spellings = new Map<string, Set<string>>()
			for (const row of warehouse.peerValues) {
				const groupKey = `${row.attributeKey}\x00${Str.toLowerCase(row.attributeValue)}`
				const bucket = spellings.get(groupKey)
				if (bucket) bucket.add(row.attributeValue)
				else spellings.set(groupKey, new Set([row.attributeValue]))
			}
			const collisions = Arr.map(
				Arr.filter([...spellings.entries()], ([, values]) => values.size > 1),
				([groupKey, values]) => ({
					kind: "attribute_key" as const,
					name: Str.split("\x00")(groupKey)[0] ?? "",
					note: Arr.join([...values].sort(), " / "),
				}),
			)
			return collisions.length === 0
				? PASS
				: fail(
						`${plural(collisions.length, "dependency name")} ${conj(collisions.length, "is", "are")} spelled more than one way. Each spelling becomes its own node, fragmenting one logical dependency across the service map.`,
						collisions,
					)
		},
	},
]
