import { Number as Num, Array as Arr, String as Str, Option } from "effect"
import { AWS_CI_SERVICE_NAMES } from "@maple/domain/aws"
import { isMapleService, UPTIME_SERVICE_NAME } from "@maple/domain/uptime"
import type {
	AuditAttributeKey,
	AuditLogCorrelation,
	AuditServiceIdentity,
	AuditServiceOrigin,
	WarehouseAuditInputs,
} from "./types"
import { conj, quoteSafely, serviceList } from "./helpers"

/** Below this a service's log volume is too small for a correlation rate to mean anything. */
const LOG_CORRELATION_MIN_LOGS = 20
/** Share of a service's logs that must lack a TraceId before correlation is worth reporting. */
const LOG_CORRELATION_FAIL_RATIO = 0.9
/** Below this share of correlated logs the bridge never sees a span; above it, it does. */
const LOG_CORRELATION_NONE_RATIO = 0.01
/** Distinct values for a single metric label above which series counts explode. */
export const METRIC_LABEL_CARDINALITY_LIMIT = 1_000

/**
 * Attribute keys people invent instead of the semconv names Maple reads. `deployment.commit_sha`
 * was Maple's own vendor key for the commit and is retired: nothing reads it any more, so it is
 * flagged like any other parallel spelling of `vcs.ref.head.revision`.
 */
const INVENTED_RESOURCE_KEYS = [
	"env",
	"environment",
	"deployment.commit_sha",
	"git.repo",
	"git.commit",
	"git.sha",
	"repo.url",
	"commit.sha",
	"app.repo_url",
	"service.env",
]

/**
 * Words that always name a secret, anywhere in the key (`db.password.hash`, `credit.card.number`),
 * unless the key ends in a metadata word. Values are never scanned, which would read every attribute map.
 */
const STRONG_SENSITIVE_WORDS = new Set([
	"password",
	"passwd",
	"creditcard",
	"cardnumber",
	"privatekey",
	"ssn",
	"cvv",
])
/** A trailing word that makes the key describe a secret: `password_changed`, `password.policy`. */
const METADATA_WORDS = new Set([
	"id",
	"kind",
	"type",
	"scope",
	"count",
	"length",
	"policy",
	"strength",
	"changed",
	"reset",
	"required",
	"enabled",
	"expired",
	"valid",
	"set",
	"present",
	"rejected",
	"cache",
	"hit",
	"used",
	"at",
	"source",
	"status",
])
/** Words that name a secret only as the key's trailing word(s): `oauth.client_secret`, not `token.scope`. */
const WEAK_SENSITIVE_WORDS = new Set([
	"token",
	"secret",
	"credential",
	"credentials",
	"apikey",
	"authorization",
	"pin",
	"accesstoken",
	"refreshtoken",
	"sessiontoken",
	"clientsecret",
	"setcookie",
	"cookie",
])
/** Captured headers whose value is a credential even though the name says nothing of the kind. */
const SENSITIVE_HEADERS = new Set(["cookie", "set-cookie", "proxy-authorization", "x-api-key"])
const HEADER_KEY = /^http\.(?:request|response)\.header\.(.+)$/
/** A leading `has`/`is` makes the key a flag about a secret, not the secret. */
const FLAG_WORDS = new Set(["has", "is"])

/** Span keys PII-01 flags, which the attribution read names an emitter for. */
export const sensitiveSpanKeys = (attributeKeys: ReadonlyArray<AuditAttributeKey>): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(attributeKeys, (row) => row.scope === "span" && looksSensitive(row.key)),
		(row) => row.key,
	)

/** True when an attribute key name looks like it carries a secret. */
export const looksSensitive = (key: string): boolean => {
	const lower = Str.toLowerCase(key)
	const header = HEADER_KEY.exec(lower)?.[1]
	if (header !== undefined && SENSITIVE_HEADERS.has(header)) return true
	const words = Arr.filter(Str.split(/[.\-_/\s]/)(lower), (word) => word !== "")
	if (Arr.some(words, (word) => FLAG_WORDS.has(word))) return false
	const last = words.at(-1) ?? ""
	const lastTwo = `${words.at(-2) ?? ""}${last}`
	if (WEAK_SENSITIVE_WORDS.has(last) || WEAK_SENSITIVE_WORDS.has(lastTwo)) return true
	if (METADATA_WORDS.has(last)) return false
	// Single words and adjacent pairs, so `credit.card` reads as `creditcard`.
	const pairs = Arr.map(Arr.drop(words, 1), (word, index) => `${words[index] ?? ""}${word}`)
	return Arr.some([...words, ...pairs], (word) => STRONG_SENSITIVE_WORDS.has(word))
}

const nameWords = (name: string): ReadonlyArray<string> =>
	Arr.filter(Str.split(/[^a-z0-9]+/)(Str.toLowerCase(name)), (word) => word !== "")

/** Same name up to separators and case, or one extra trailing word (`api` / `api-server`). */
export const isNameVariant = (a: string, b: string): boolean => {
	const [x, y] = [nameWords(a), nameWords(b)]
	const [short, long] = x.length <= y.length ? [x, y] : [y, x]
	if (short.length === 0 || Num.subtract(long.length, short.length) > 1) return false
	return Arr.every(short, (word, index) => long[index] === word)
}

/** `maple_ai.*` is stamped by Maple's own ingest on agent spans (see `gen-ai.ts`), not by the customer. */
export const isMapleWrittenKey = (key: string): boolean => Str.startsWith("maple_ai.")(Str.toLowerCase(key))

// Per-service checks only make sense for services the user instruments. Maple writes some services
// itself (uptime checks, CI traces, pulled integration metrics) and client apps lack server traits by
// design, so each service is classified once and the checks read that classification.

/** `CI_SERVICE_NAME` in `@maple/domain/tinybird/datasources`; imported, it would pull the warehouse schema in here. */
const CI_TRACES_SERVICE_NAME = "github-actions"

/** Service names Maple writes on the user's behalf; the raw log read skips them outright. */
export const MAPLE_GENERATED_SERVICE_NAMES: ReadonlyArray<string> = [
	UPTIME_SERVICE_NAME,
	CI_TRACES_SERVICE_NAME,
	AWS_CI_SERVICE_NAMES.codebuild,
	AWS_CI_SERVICE_NAMES.codepipeline,
]

/** Metric services the Cloudflare analytics integration writes, one per zone, worker or queue. */
export const MAPLE_INTEGRATION_SERVICE_PREFIXES: ReadonlyArray<string> = [
	"cloudflare/",
	"cloudflare-worker/",
	"cloudflare-queue/",
]

/** SDK languages that only ever run on a user's device. */
const CLIENT_SDK_LANGUAGES = new Set(["webjs", "swift"])
const PREVIEW_ENVIRONMENT = /^(?:pr-\d+|preview(?:[-_].*)?)$/i

/** Classifies one service; an unknown identity (metric-only services) is judged by name. */
export const classifyService = (
	serviceName: string,
	identity: AuditServiceIdentity | undefined,
): AuditServiceOrigin => {
	const namespaces = identity?.namespaces ?? []
	if (
		MAPLE_GENERATED_SERVICE_NAMES.includes(serviceName) ||
		Arr.some(namespaces, (namespace) => isMapleService({ serviceName, serviceNamespace: namespace })) ||
		Arr.some(MAPLE_INTEGRATION_SERVICE_PREFIXES, (prefix) => Str.startsWith(prefix)(serviceName))
	) {
		return "maple"
	}
	if (identity === undefined) return "app"
	const environments = identity.environments
	// A CLI tags itself with a `cli` environment; browsers and mobile apps by SDK language.
	const cliOnly =
		environments.length > 0 && Arr.every(environments, (env) => Str.toLowerCase(env) === "cli")
	if (
		cliOnly ||
		Arr.some(identity.sdkLanguages, (lang) => CLIENT_SDK_LANGUAGES.has(Str.toLowerCase(lang)))
	) {
		return "client"
	}
	return environments.length > 0 && Arr.every(environments, (env) => PREVIEW_ENVIRONMENT.test(env))
		? "preview"
		: "app"
}

const originCache = new WeakMap<WarehouseAuditInputs, (serviceName: string) => AuditServiceOrigin>()

/** Memoized per snapshot: every check asks, the answer never changes within one audit. */
export const serviceOrigin = (
	warehouse: WarehouseAuditInputs,
): ((serviceName: string) => AuditServiceOrigin) => {
	const cached = originCache.get(warehouse)
	if (cached) return cached
	const identities = new Map(
		Arr.map(warehouse.services, (identity) => [identity.serviceName, identity] as const),
	)
	const origins = new Map<string, AuditServiceOrigin>()
	const lookup = (serviceName: string): AuditServiceOrigin => {
		const known = origins.get(serviceName)
		if (known) return known
		const origin = classifyService(serviceName, identities.get(serviceName))
		origins.set(serviceName, origin)
		return origin
	}
	originCache.set(warehouse, lookup)
	return lookup
}

/**
 * The snapshot with every Maple-written service removed from the per-service inputs, so no check can
 * blame the user for telemetry Maple produces. Org-wide trace totals lose the removed services'
 * traces too.
 */
export const withoutMapleServices = (warehouse: WarehouseAuditInputs): WarehouseAuditInputs => {
	const origin = serviceOrigin(warehouse)
	const isUsers = (serviceName: string) => origin(serviceName) !== "maple"
	const byUsers = <A extends { readonly serviceName: string }>(rows: ReadonlyArray<A> | undefined) =>
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(rows), (rows) =>
				Arr.filter(rows, (row) => isUsers(row.serviceName)),
			),
		)
	const metricLabelSeries = byUsers(warehouse.metricLabelSeries)
	const spanNameTemplates = byUsers(warehouse.spanNameTemplates)
	const serviceResourceKeys = byUsers(warehouse.serviceResourceKeys)
	const traces = warehouse.traceCompleteness
	const mapleRootless = Arr.filter(traces?.rootless ?? [], (row) => !isUsers(row.entryService))
	const minus = (pick: (row: (typeof mapleRootless)[number]) => number) =>
		Arr.reduce(mapleRootless, 0, (sum, row) => Num.sum(sum, pick(row)))
	const scoped: WarehouseAuditInputs = {
		...warehouse,
		serviceUsage: Arr.filter(warehouse.serviceUsage, (row) => isUsers(row.serviceName)),
		spanShape: Arr.filter(warehouse.spanShape, (row) => isUsers(row.serviceName)),
		logSeverity: Arr.filter(warehouse.logSeverity, (row) => isUsers(row.serviceName)),
		dbEdges: Arr.filter(warehouse.dbEdges, (row) => isUsers(row.serviceName)),
		logCorrelation: Arr.filter(warehouse.logCorrelation, (row) => isUsers(row.serviceName)),
		resourceKeyServices: Arr.filter(warehouse.resourceKeyServices, (row) => isUsers(row.serviceName)),
		...Option.match(Option.fromUndefinedOr(metricLabelSeries), {
			onNone: () => undefined,
			onSome: (metricLabelSeries) => ({ metricLabelSeries }),
		}),
		...Option.match(Option.fromUndefinedOr(spanNameTemplates), {
			onNone: () => undefined,
			onSome: (spanNameTemplates) => ({ spanNameTemplates }),
		}),
		...Option.match(Option.fromUndefinedOr(serviceResourceKeys), {
			onNone: () => undefined,
			onSome: (serviceResourceKeys) => ({ serviceResourceKeys }),
		}),
		traceCompleteness: Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(traces), (traces) => ({
				...traces,
				orphans: Arr.filter(traces.orphans, (row) => isUsers(row.serviceName)),
				inboundRoutes: Arr.filter(traces.inboundRoutes, (row) => isUsers(row.serviceName)),
				rootless: Arr.map(
					Arr.filter(traces.rootless, (row) => isUsers(row.entryService)),
					(row) => ({
						...row,
						orgTraceCount: Num.subtract(
							row.orgTraceCount,
							minus((r) => r.traceCount),
						),
						orgRootlessCount: Num.subtract(
							row.orgRootlessCount,
							minus((r) => r.rootlessCount),
						),
						orgSampledRootlessCount: Num.subtract(
							row.orgSampledRootlessCount,
							minus((r) => r.sampledRootlessCount),
						),
						orgExternalParentCount: Num.subtract(
							row.orgExternalParentCount,
							minus((r) => r.externalParentCount),
						),
					}),
				),
			})),
		),
	}
	// The scoped snapshot classifies exactly like the original.
	originCache.set(scoped, origin)
	return scoped
}

/** The invented resource keys present in an attribute inventory, which RES-06 reports. */
export const inventedResourceKeys = (
	attributeKeys: ReadonlyArray<AuditAttributeKey>,
): ReadonlyArray<string> => {
	const present = new Set(
		Arr.map(
			Arr.filter(attributeKeys, (row) => row.scope === "resource"),
			(row) => row.key,
		),
	)
	return Arr.filter(INVENTED_RESOURCE_KEYS, (key) => present.has(key))
}

/** Metric labels past the cardinality limit, which MET-01 reports. */
export const explodedMetricLabels = (labels: WarehouseAuditInputs["metricLabels"]): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(labels, (label) => label.valueCardinality > METRIC_LABEL_CARDINALITY_LIMIT),
		(label) => label.attributeKey,
	)

/** The semconv key each invented one stands in for. */
const INVENTED_KEY_TARGETS = new Map<string, string>([
	["env", "deployment.environment.name"],
	["environment", "deployment.environment.name"],
	["service.env", "deployment.environment.name"],
	["deployment.commit_sha", "vcs.ref.head.revision"],
	["git.commit", "vcs.ref.head.revision"],
	["git.sha", "vcs.ref.head.revision"],
	["commit.sha", "vcs.ref.head.revision"],
	["git.repo", "vcs.repository.url.full"],
	["repo.url", "vcs.repository.url.full"],
	["app.repo_url", "vcs.repository.url.full"],
])
const COMMIT_SHA = /^[0-9a-f]{7,40}$/i
const VERSION = /^v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.-]+)?$/

/** Where an invented key belongs, judged by what it holds: a "commit" key carrying `1.2.0+85` is a version. */
const inventedKeyTarget = (key: string, sample: string | undefined): string => {
	const target = INVENTED_KEY_TARGETS.get(key) ?? "its semantic-convention key"
	if (target !== "vcs.ref.head.revision" || sample === undefined || COMMIT_SHA.test(sample)) return target
	return VERSION.test(sample) ? "service.version" : target
}

/**
 * The `[invented, semconv]` pairs whose values the attribution read compares per service, so RES-06
 * can say "remove the duplicate" rather than "rename". A commit key is also compared to the version.
 */
export const inventedKeyTwins = (keys: ReadonlyArray<string>): ReadonlyArray<readonly [string, string]> =>
	Arr.flatMap(keys, (key) => {
		const target = INVENTED_KEY_TARGETS.get(key)
		if (target === undefined) return []
		return target === "vcs.ref.head.revision"
			? [[key, target] as const, [key, "service.version"] as const]
			: [[key, target] as const]
	})

export const inventedKeyNote = (
	key: string,
	services: ReadonlyArray<string>,
	duplicates: ReadonlyArray<{ readonly serviceName: string; readonly duplicateOf: string }>,
	sample: string | undefined,
): string => {
	const quoted = sample === undefined ? "" : quoteSafely(sample)
	const value = quoted === "" ? "" : `e.g. "${quoted}"; `
	const renamers = Arr.filter(
		services,
		(service) => !Arr.some(duplicates, (row) => row.serviceName === service),
	)
	const [duplicate] = duplicates
	// Every emitter already sends the semconv key with the same value: the key is pure duplication.
	if (duplicate !== undefined && renamers.length === 0) {
		// The action leads so clipping drops the sample, not the fix.
		return `same value as its \`${duplicate.duplicateOf}\`, so remove this key; from ${serviceList(Arr.map(duplicates, (row) => row.serviceName))}${quoted === "" ? "" : `; e.g. "${quoted}"`}`
	}
	const from = renamers.length === 0 ? "" : `from ${serviceList(renamers)}; `
	const target = inventedKeyTarget(key, sample)
	const looksLikeVersion = target === "service.version" && INVENTED_KEY_TARGETS.get(key) !== target
	const removeToo =
		duplicate === undefined
			? ""
			: `; remove it on ${serviceList(Arr.map(duplicates, (row) => row.serviceName))}, which already ${conj(duplicates.length, "sends", "send")} \`${duplicate.duplicateOf}\``
	return `${from}${value}${looksLikeVersion ? "holds a version, so send it as" : "rename to"} \`${target}\`${removeToo}`
}

/**
 * LOG-02's split of traced services whose logs mostly lack trace context: `bridgeless` never
 * correlate, `outside` correlate sometimes (the bridge works, those lines sit outside any span).
 */
export const classifyLogCorrelation = (
	warehouse: Pick<WarehouseAuditInputs, "serviceUsage" | "logCorrelation">,
): {
	readonly bridgeless: ReadonlyArray<AuditLogCorrelation>
	readonly outside: ReadonlyArray<AuditLogCorrelation>
} => {
	const traced = new Set(
		Arr.map(
			Arr.filter(warehouse.serviceUsage, (s) => s.traceCount > 0),
			(s) => s.serviceName,
		),
	)
	const eligible = Arr.filter(
		warehouse.logCorrelation,
		(row) =>
			traced.has(row.serviceName) &&
			row.logCount >= LOG_CORRELATION_MIN_LOGS &&
			Num.divideUnsafe(row.uncorrelatedCount, row.logCount) > LOG_CORRELATION_FAIL_RATIO,
	)
	const neverCorrelated = (row: AuditLogCorrelation) =>
		Num.divideUnsafe(Num.subtract(row.logCount, row.uncorrelatedCount), row.logCount) <
		LOG_CORRELATION_NONE_RATIO
	return {
		bridgeless: Arr.filter(eligible, neverCorrelated),
		outside: Arr.filter(eligible, (row) => !neverCorrelated(row)),
	}
}
