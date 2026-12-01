import { Array as Arr, Option } from "effect"
// Catalog for the Security Center's Exposure tab: request paths that only scanners ask for, and
// the user agents of named scanning tools. Pure data, so the web bundle can import it; the SQL
// built from it lives in `tinybird/security-telemetry-columns.ts`.

export type ProbeCategory =
	| "secrets"
	| "source_control"
	| "debug_endpoints"
	| "path_traversal"
	| "admin_panels"
	| "exploits"
	| "cms"

export interface ProbeCategoryInfo {
	readonly id: ProbeCategory
	readonly label: string
	/** A success answer means the probe likely found something: the service served what was asked. */
	readonly critical: boolean
}

/** Categories in display order. */
export const PROBE_CATEGORIES: ReadonlyArray<ProbeCategoryInfo> = [
	{ id: "secrets", label: "Secrets and credential files", critical: true },
	{ id: "source_control", label: "Source control metadata", critical: true },
	{ id: "debug_endpoints", label: "Debug and status endpoints", critical: true },
	{ id: "path_traversal", label: "Path traversal", critical: true },
	{ id: "admin_panels", label: "Database admin panels", critical: true },
	{ id: "exploits", label: "Known exploit paths", critical: true },
	{ id: "cms", label: "WordPress", critical: false },
]

export interface ProbeSignature {
	/** Matched case-insensitively in the request path and query. */
	readonly token: string
	readonly category: ProbeCategory
	/** Match only at the start of the path: `/api/server-status` is a health check, not a probe. */
	readonly anchored?: boolean
}

/**
 * Paths a real application almost never serves. Tokens are specific on purpose: a bare `.php` or
 * `/admin` would mark every request of a PHP app or an admin UI as a probe.
 */
export const PROBE_SIGNATURES: ReadonlyArray<ProbeSignature> = [
	{ token: "/.env", category: "secrets" },
	{ token: "/.aws/", category: "secrets" },
	{ token: "/.ssh/", category: "secrets" },
	{ token: "/id_rsa", category: "secrets" },
	{ token: "/.npmrc", category: "secrets" },
	{ token: "/.htpasswd", category: "secrets" },
	{ token: "/.docker/config.json", category: "secrets" },
	{ token: "/.vscode/sftp.json", category: "secrets" },
	{ token: "/.s3cfg", category: "secrets" },
	{ token: "/wp-config.php", category: "secrets" },
	{ token: "/.git/", category: "source_control" },
	{ token: "/.svn/", category: "source_control" },
	{ token: "/.hg/", category: "source_control" },
	{ token: "/.ds_store", category: "source_control" },
	{ token: "/actuator/env", category: "debug_endpoints", anchored: true },
	{ token: "/actuator/heapdump", category: "debug_endpoints", anchored: true },
	{ token: "/actuator/configprops", category: "debug_endpoints", anchored: true },
	{ token: "/actuator/gateway", category: "debug_endpoints", anchored: true },
	{ token: "/server-status", category: "debug_endpoints", anchored: true },
	{ token: "/server-info", category: "debug_endpoints", anchored: true },
	{ token: "phpinfo", category: "debug_endpoints" },
	{ token: "/info.php", category: "debug_endpoints" },
	{ token: "/_profiler", category: "debug_endpoints", anchored: true },
	{ token: "/debug/pprof", category: "debug_endpoints", anchored: true },
	{ token: "/telescope/requests", category: "debug_endpoints", anchored: true },
	{ token: "../", category: "path_traversal" },
	{ token: "..%2f", category: "path_traversal" },
	{ token: "%2e%2e", category: "path_traversal" },
	{ token: "..%5c", category: "path_traversal" },
	{ token: "%252e%252e", category: "path_traversal" },
	{ token: "/etc/passwd", category: "path_traversal" },
	{ token: "/proc/self/environ", category: "path_traversal" },
	{ token: "win.ini", category: "path_traversal" },
	{ token: "/phpmyadmin", category: "admin_panels" },
	{ token: "/pma/", category: "admin_panels" },
	{ token: "/adminer", category: "admin_panels" },
	{ token: "/vendor/phpunit", category: "exploits" },
	{ token: "eval-stdin.php", category: "exploits" },
	{ token: "/boaform", category: "exploits" },
	{ token: "/hnap1", category: "exploits" },
	{ token: "/goform/", category: "exploits" },
	{ token: "/cgi-bin/luci", category: "exploits" },
	{ token: "/wp-admin", category: "cms" },
	{ token: "/wp-login.php", category: "cms" },
	{ token: "/xmlrpc.php", category: "cms" },
	{ token: "/wp-includes/", category: "cms" },
	{ token: "/wp-content/plugins/", category: "cms" },
]

/** What a named scanning tool does, for its badge. */
export type ScannerKind = "survey" | "vulnerability" | "fuzzer" | "agent"

export const SCANNER_KIND_LABELS = {
	survey: "Internet-wide survey scanner",
	vulnerability: "Vulnerability scanner",
	fuzzer: "Path fuzzer",
	agent: "AI agent",
} as const satisfies Record<ScannerKind, string>

export interface ScannerAgent {
	/** Matched case-insensitively anywhere in the user agent. */
	readonly token: string
	readonly name: string
	readonly kind: ScannerKind
	/** An autonomous attack agent: one request from it marks the source as an attack chain. */
	readonly autonomous?: boolean
}

/** Scanning tools that name themselves. Generic clients (curl, python-requests) are left out. */
export const SCANNER_AGENTS: ReadonlyArray<ScannerAgent> = [
	{ token: "zgrab", name: "ZGrab", kind: "survey" },
	{ token: "masscan", name: "Masscan", kind: "survey" },
	{ token: "nuclei", name: "Nuclei", kind: "vulnerability" },
	{ token: "sqlmap", name: "sqlmap", kind: "vulnerability" },
	{ token: "nikto", name: "Nikto", kind: "vulnerability" },
	{ token: "nmap", name: "Nmap", kind: "survey" },
	{ token: "gobuster", name: "Gobuster", kind: "fuzzer" },
	{ token: "dirbuster", name: "DirBuster", kind: "fuzzer" },
	{ token: "fuzz faster u fool", name: "ffuf", kind: "fuzzer" },
	{ token: "wpscan", name: "WPScan", kind: "vulnerability" },
	{ token: "whatweb", name: "WhatWeb", kind: "vulnerability" },
	{ token: "acunetix", name: "Acunetix", kind: "vulnerability" },
	{ token: "nessus", name: "Nessus", kind: "vulnerability" },
	{ token: "censysinspect", name: "Censys", kind: "survey" },
	{ token: "palo alto networks", name: "Palo Alto Expanse", kind: "survey" },
	{ token: "l9explore", name: "LeakIX", kind: "survey" },
	{ token: "l9tcpid", name: "LeakIX", kind: "survey" },
	{ token: "modatscanner", name: "Modat", kind: "survey" },
	{ token: "internetmeasurement", name: "Driftnet", kind: "survey" },
	// ARTEX, an autonomous pentest agent. norma is the SDK behind its WebFetch tool, which benign
	// LLM agents use too, so it names the client without marking a chain.
	{ token: "artex-enrich", name: "ARTEX", kind: "agent", autonomous: true },
	{ token: "norma/", name: "norma agent SDK", kind: "agent" },
]

const KIND_BY_NAME = new Map(Arr.map(SCANNER_AGENTS, (agent) => [agent.name, agent.kind]))

/** The kind of a stored `Scanner` name, undefined for `''` or a name no longer in the catalog. */
export const scannerKindOf = (name: string): ScannerKind | undefined => KIND_BY_NAME.get(name)

const CATEGORY_BY_TOKEN = new Map(
	Arr.map(PROBE_SIGNATURES, (signature) => [signature.token, signature.category]),
)

/** The category of a stored `Signature`, undefined for `''` (a scanner request on an ordinary path). */
export const probeCategoryOf = (signature: string): ProbeCategory | undefined =>
	CATEGORY_BY_TOKEN.get(signature)

const isCritical = (signature: ProbeSignature) =>
	Option.exists(
		Arr.findFirst(PROBE_CATEGORIES, (category) => category.id === signature.category),
		(category) => category.critical === true,
	)

/** Critical signatures, matched first so a WordPress token earlier in a path cannot hide one. */
export const CRITICAL_PROBE_SIGNATURES: ReadonlyArray<ProbeSignature> = Arr.filter(
	PROBE_SIGNATURES,
	isCritical,
)

export const OTHER_PROBE_SIGNATURES: ReadonlyArray<ProbeSignature> = Arr.filter(
	PROBE_SIGNATURES,
	(signature) => !isCritical(signature),
)

/** Autonomous agents' names, read apart from a source's other tools so none can hide them. */
export const AUTONOMOUS_SCANNER_NAMES: ReadonlyArray<string> = Arr.map(
	Arr.filter(SCANNER_AGENTS, (agent) => agent.autonomous === true),
	(agent) => agent.name,
)

/** Steps of a multi-stage attack a source's probes can show, in display order. */
export const ATTACK_STAGES = ["sweep", "exploit", "persisted"] as const
export type AttackStage = (typeof ATTACK_STAGES)[number]

/** A stage's name in a table cell (`short`) and in a sentence (`long`). */
export const ATTACK_STAGE_LABELS = {
	sweep: { short: "Sweep", long: "probed three or more categories" },
	exploit: { short: "Exploit paths", long: "tried traversal or exploit paths" },
	persisted: { short: "Past a denial", long: "was answered again after being refused" },
} as const satisfies Record<AttackStage, { readonly short: string; readonly long: string }>

const SWEEP_MIN_CATEGORIES = 3
const PERSIST_MIN_SECONDS = 60

export interface SourceActivity {
	/** Distinct stored `Signature`s the source sent, `''` included. */
	readonly probed: ReadonlyArray<string>
	/** Requests refused with 401, 403 or 429. */
	readonly denied: number
	/** Seconds from the first refused request to the last one answered with a 2xx or 3xx. */
	readonly passedDenialSeconds: number
}

/** The stages a source's probes show, in `ATTACK_STAGES` order. */
export const attackStagesOf = (source: SourceActivity): ReadonlyArray<AttackStage> => {
	const categories = new Set(
		Arr.flatMap(source.probed, (signature) => {
			const category = probeCategoryOf(signature)
			return category === undefined ? [] : [category]
		}),
	)
	return Arr.filter(
		[
			categories.size >= SWEEP_MIN_CATEGORIES ? "sweep" : undefined,
			categories.has("path_traversal") || categories.has("exploits") ? "exploit" : undefined,
			source.denied > 0 && source.passedDenialSeconds >= PERSIST_MIN_SECONDS ? "persisted" : undefined,
		],
		(stage): stage is AttackStage => stage !== undefined,
	)
}

/**
 * Why a source is an automated attack chain: every stage, or an autonomous agent's user agent.
 * Empty when it is not one.
 */
export const attackChainReasons = (source: {
	readonly agent?: string
	readonly stages?: ReadonlyArray<AttackStage>
}): ReadonlyArray<string> => {
	const agent = source.agent ?? ""
	const stages = source.stages ?? []
	return agent === "" && stages.length < ATTACK_STAGES.length
		? []
		: [
				...(agent === "" ? [] : [`sent the ${agent} user agent`]),
				...Arr.map(stages, (stage) => ATTACK_STAGE_LABELS[stage].long),
			]
}

const isCriticalSignature = (signature: string): boolean => {
	const category = probeCategoryOf(signature)
	return Arr.some(PROBE_CATEGORIES, (info) => info.id === category && info.critical)
}

/** A service answering this share of distinct critical probes, and at least this many, serves every path. */
const CATCH_ALL_SHARE = 0.8
const CATCH_ALL_MIN_ANSWERED = 3

export interface CatchAllService {
	readonly service: string
	readonly answered: number
	readonly probed: number
}

/**
 * Services that answer most critical probe paths with a success: a single-page app or soft-404 route
 * serves its index page for `/.env` too, so their answers are a warning, not an exposure.
 */
export const catchAllServices = (
	signatures: ReadonlyArray<{
		readonly signature: string
		readonly service: string
		readonly inPath: number
		readonly answered: number
	}>,
): ReadonlyArray<CatchAllService> => {
	// Probes in the path only: a query-only probe cannot be answered, so it would only dilute the share.
	const probes = Arr.filter(signatures, (row) => isCriticalSignature(row.signature) && row.inPath > 0)
	return Arr.flatMap([...new Set(Arr.map(probes, (row) => row.service))], (service) => {
		const own = Arr.filter(probes, (row) => row.service === service)
		const probed = new Set(Arr.map(own, (row) => row.signature)).size
		const answered = new Set(
			Arr.map(
				Arr.filter(own, (row) => row.answered > 0),
				(row) => row.signature,
			),
		).size
		return answered >= CATCH_ALL_MIN_ANSWERED && answered / probed >= CATCH_ALL_SHARE
			? [{ service, answered, probed }]
			: []
	})
}
