import { createServer } from "node:http"
import { join } from "node:path"
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node"
import { Clock, Console, Effect, FileSystem, Graph, Number as Num, Option, Schema, Semaphore } from "effect"
import { CliError, Command, Flag } from "effect/cli"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type GraphQuery, indexGraph, isRepositoryName, queryGraph } from "./lib/effect-graph.mjs"
import {
	audit,
	type Access,
	type Audit,
	type Factory,
	type Service,
	MAX_HELPER_DEPTH,
	type Provision,
	type Site,
	type Write,
} from "./lib/effect-audit-scan.ts"
import {
	type CoverageBaseline,
	type CoverageReport,
	formatCoverage,
	reviewCoverage,
} from "./lib/effect-coverage.ts"
import { COVERAGE_BASELINE } from "./lib/effect-coverage-baseline.ts"
import {
	AuditReportSchema,
	compareScoreReports,
	formatScoreReport,
	parseBaselineReport,
	scoreAudit,
	type ScoreReport,
} from "./lib/effect-score.ts"

const location = (site: Site) => `${site.file}:${site.line}`
const isRepository = isRepositoryName
// These indices come from the same immutable graph.
const nodeAt = (graph: Audit["graph"], index: Graph.NodeIndex) =>
	Option.getOrThrow(Graph.getNode(graph, index))
const edgeAt = (graph: Audit["graph"], index: Graph.EdgeIndex) =>
	Option.getOrThrow(Graph.getEdge(graph, index))

type AuditInput = Omit<Audit, "provisions" | "factories"> & {
	provisions?: Provision[]
	factories?: Factory[] | undefined
}

interface Finding extends Site {
	serviceId: string
	targetServiceId?: string
	rule: string
	message: string
}

export function auditLimitations(writes: Write[]) {
	const unattributedWrites = writes.filter((w) => !w.owner).length
	return {
		helperWriteMaxDepth: MAX_HELPER_DEPTH,
		unattributedWrites,
		notes: [
			`Top-level helper writes are attributed across static calls and yield* references up to ${MAX_HELPER_DEPTH} hops; dynamic/polymorphic callbacks and deeper chains remain unattributed rather than guessed.`,
			"Multi-method helper factories conservatively attribute writes in the factory body to services that construct the factory.",
			"Raw SQL detection matches static Orm.sql (@maple-dev/effect-orm/database) INSERT/UPDATE/DELETE statements targeting declared packages/db/src/tables PG.table names; dynamic table expressions and non-Postgres SQL are excluded.",
			"Layer composition edges use TypeScript Layer<ROut, E, RIn> types across Layer.provide/provideMerge/merge/mergeAll; sibling merges do not add dependencies, opaque multi-service layer factories are not guessed, and provision-only edges do not inflate split counts.",
		],
	}
}

function formatWriteDetail(write: Write) {
	const op = write.source === "raw-sql" ? `raw-sql ${write.operation}` : write.operation
	const helper = write.helper
		? ` via ${write.helper}${write.callChain && write.callChain.length > 0 ? ` (${write.callChain.map(location).join(" → ")})` : ""}`
		: ""
	return `${op} ${write.table} at ${location(write)}${helper}`
}

// Keep the service identity alongside each finding for navigation, including same-named keys.
export function review({ graph, consumers, writes }: AuditInput) {
	const findings: Finding[] = []
	const byId = new Map(Array.from(graph, ([, service]) => [service.id, service]))
	function report(
		rule: string,
		serviceId: string,
		{ file, line }: Site,
		message: string,
		targetServiceId?: string,
	) {
		findings.push({
			rule,
			serviceId,
			...(targetServiceId !== undefined ? { targetServiceId } : undefined),
			file,
			line,
			message,
		})
	}

	for (const access of consumers) {
		const target = byId.get(access.target)
		if (!target || !/^apps\/[^/]+\/src\/(routes|mcp|handlers)\//.test(access.file)) continue
		if (target.name === "Database" || isRepository(target.name)) {
			report(
				"direct-storage",
				target.id,
				access,
				`Handler accesses ${target.name} via ${access.via}. Check whether a service should own this operation.`,
			)
		}
	}
	for (const [index, service] of graph) {
		// Split counts strictly track direct service dependencies, never layer-provision-only edges.
		const count = Graph.successors(graph, index).length
		const largest = service.implementations.toSorted((a, b) => Num.subtract(b.lines, a.lines))[0]
		if (largest && (count >= 10 || largest.lines >= 1000)) {
			report(
				"split",
				service.id,
				largest,
				`${service.name} — ${count} direct ${count === 1 ? "dependency" : "dependencies"}, ${largest.lines} lines in its largest implementation.`,
			)
		}
		if (isRepository(service.name)) {
			for (const edge of Graph.outgoingEdges(graph, index)) {
				const { data: access, target: next } = edgeAt(graph, edge)
				const target = nodeAt(graph, next)
				if (target.name.endsWith("Service"))
					report(
						"repository-dependency",
						service.id,
						access,
						`${service.name} depends on ${target.name}. Check the direction of this dependency.`,
						target.id,
					)
			}
		}
	}

	// Preserve strict Repository/Store boundary guardrails: only direct factory writes claim exclusive
	// repository ownership, and callers invoking a transactional helper from the repository's own file
	// stay in review evidence (`sharedTables`) rather than triggering a strict violation.
	const repositoryWrites = new Map<string, Write>()
	for (const write of writes) {
		if (
			write.owner &&
			!write.helper &&
			isRepository(byId.get(write.owner)?.name ?? "") &&
			!repositoryWrites.has(write.table)
		) {
			repositoryWrites.set(write.table, write)
		}
	}
	const seen = new Set<string>()
	for (const write of writes) {
		const other = repositoryWrites.get(write.table)
		if (!write.owner || !other?.owner || other.owner === write.owner) continue
		const repo = byId.get(other.owner)
		if (write.helper && repo && write.file === repo.file) continue
		const key = `${write.owner}#${write.table}`
		if (seen.has(key)) continue
		seen.add(key)
		const caller = byId.get(write.owner)?.name
		const op = write.source === "raw-sql" ? `raw SQL ${write.operation}` : write.operation
		const via = write.helper ? ` via ${write.helper}` : ""
		report(
			"shared-write",
			write.owner,
			write,
			`${caller} calls ${op} on ${write.table}${via}. ${repo?.name} also writes it at ${location(other)}.`,
			other.owner,
		)
	}
	// Show a concrete path per cyclic component, including single-node loops.
	for (const component of Graph.stronglyConnectedComponents(graph)) {
		const first = component[0]
		if (first === undefined || (component.length === 1 && !Graph.hasEdge(graph, first, first))) continue
		const cycle = Graph.findCycle(Graph.inducedSubgraph(graph, component))
		if (Option.isNone(cycle)) continue
		const closing = cycle.value.edges.at(-1)
		if (closing !== undefined) {
			report(
				"cycle",
				nodeAt(graph, edgeAt(graph, closing).source).id,
				edgeAt(graph, closing).data,
				cycle.value.path.map((index) => nodeAt(graph, index).name).join(" → "),
			)
		}
	}
	return findings
}

class AuditInputError extends Schema.TaggedError<AuditInputError>()("AuditInputError", {
	message: Schema.String,
}) {}

const resolveRoot = Effect.fn("EffectAudit.resolveRoot")(function* (graph: Audit["graph"], name: string) {
	const matches = Graph.findNodes(graph, (service) => service.name === name || service.id === name)
	const root = matches[0]
	if (root === undefined) return yield* new AuditInputError({ message: "Unknown service " + name })
	if (matches.length > 1) {
		const ids = matches.map((index) => nodeAt(graph, index).id)
		return yield* new AuditInputError({ message: "Choose a qualified service ID from " + ids.join(", ") })
	}
	return root
})

export const tree = Effect.fn("EffectAudit.tree")(function* (graph: Audit["graph"], name: string) {
	const root = yield* resolveRoot(graph, name)
	const expanded = new Set<Graph.NodeIndex>()
	const service = nodeAt(graph, root)
	const lines = [`${service.name} at ${location(service)}`]
	function renderChildren(parent: Graph.NodeIndex, indent: string) {
		expanded.add(parent)
		for (const child of Graph.successors(graph, parent)) {
			const first = Graph.edgesBetween(graph, parent, child)[0]
			if (first === undefined) continue
			const access = edgeAt(graph, first).data
			const repeated = expanded.has(child)
			lines.push(
				`${indent}${nodeAt(graph, child).name} (${access.via} at ${location(access)})${repeated ? " [see above]" : ""}`,
			)
			if (!repeated) renderChildren(child, indent + "  ")
		}
	}
	renderChildren(root, "  ")
	return lines.join("\n")
})

// The browser builds its own index from these records. Keep derived tables and the
// flat copy of layer provisions out of the embedded report.
function reportData(result: AuditInput) {
	const { files, graph, consumers, writes, provisions = [] } = result
	const provisionsBySource = new Map<string, Provision[]>()
	for (const provision of provisions) {
		const list = provisionsBySource.get(provision.source) ?? []
		list.push(provision)
		provisionsBySource.set(provision.source, list)
	}
	const services = Array.from(graph, ([index, service]) => ({
		...service,
		accesses: Graph.outgoingEdges(graph, index).map((edge) => edgeAt(graph, edge).data),
		provisions: provisionsBySource.get(service.id) ?? [],
	}))
	return {
		files,
		services,
		consumers,
		writes,
		findings: review(result),
		limitations: auditLimitations(writes),
	}
}

export function jsonReport(result: AuditInput) {
	const data = reportData(result)
	const { sharedTables, writeSites, provisionOnlyLinkCount } = indexGraph(
		data.services,
		data.findings,
		data.writes,
	)
	return {
		...data,
		provisions: result.provisions ?? [],
		factories: result.factories ?? [],
		sharedTables,
		writeSiteCount: writeSites.length,
		provisionOnlyLinkCount,
	}
}

export const graphReport = Effect.fn("EffectAudit.graphReport")(function* (
	result: AuditInput,
	query: GraphQuery,
) {
	const { services, files, consumers, writes, limitations, findings } = reportData(result)
	const index = indexGraph(services, findings, writes)
	const focus =
		query.focus === undefined
			? undefined
			: yield* resolveRoot(result.graph, query.focus).pipe(
					Effect.map((index) => nodeAt(result.graph, index).id),
				)
	const { results, connections, sharedTables, total } = queryGraph(index, { ...query, focus })
	const coWriters =
		query.mode === "writes"
			? sharedTables.flatMap((t) =>
					t.writers
						.map((w) => index.byId.get(w.serviceId))
						.filter((s): s is NonNullable<typeof s> => s !== undefined),
				)
			: []
	const included = new Set([...results, ...connections.flatMap((e) => [e.source, e.target]), ...coWriters])
	return {
		files,
		mode: focus ? "focus" : query.mode,
		totalMatches: total,
		matches: results.map((s) => s.id),
		nodes: [...included].map((s) => ({
			id: s.id,
			name: s.name,
			domain: s.domain,
			file: s.file,
			line: s.line,
			callers: s.callers.size,
			dependencies: s.dependencies.size,
			layerCallers: s.layerCallers.size,
			layerDependencies: s.layerDependencies.size,
			provisionOnlyDependencies: s.provisionOnlyDependencies.size,
			writes: s.writes.length,
			sharedTables: s.sharedTables.map((t) => ({
				table: t.table,
				classification: t.classification,
				severity: t.severity,
				writerCount: t.writerCount,
				siteCount: t.siteCount,
			})),
			largest: s.largest ?? null,
			findings: s.issues,
		})),
		edges: connections.map(({ source, target, sites, provisionSites, kind, cross }) => ({
			source: source.id,
			target: target.id,
			cross,
			kind,
			sites: sites.map(({ file, line, via }) => ({ file, line, via })),
			provisionSites: provisionSites.map(({ file, line, via }) => ({ file, line, via })),
		})),
		...(focus !== undefined
			? {
					consumers: consumers.filter((access) => access.target === focus),
					writes: writes.filter((write) => write.owner === focus),
				}
			: undefined),
		...(focus !== undefined || query.mode === "writes" ? { sharedTables } : undefined),
		limitations,
	}
})

function formatGraph(report: Effect.Success<ReturnType<typeof graphReport>>) {
	const summary = [
		`${report.matches.length} of ${report.totalMatches} matches, ${report.nodes.length} nodes, ${report.edges.length} links`,
	]
	const names = new Map(report.nodes.map((s) => [s.id, s.name]))
	for (const s of report.nodes.slice(0, report.matches.length)) {
		const layerNote = s.provisionOnlyDependencies > 0 ? ` (+${s.provisionOnlyDependencies} layer)` : ""
		const writesNote = s.writes > 0 ? ` · ${s.writes} ${s.writes === 1 ? "write" : "writes"}` : ""
		summary.push(
			`${s.id}  ${s.dependencies} deps${layerNote} · ${s.callers} ${s.callers === 1 ? "caller" : "callers"} · ${s.largest?.lines ?? "—"} lines${writesNote}`,
		)
		for (const issue of s.findings) summary.push(`  [${issue.rule}] ${location(issue)}  ${issue.message}`)
	}
	if (report.mode === "focus" || report.mode === "cross") {
		for (const { source, target, kind, sites, provisionSites } of report.edges) {
			const parts: string[] = []
			if (sites.length > 0) parts.push(sites.map((s) => `${s.via} ${location(s)}`).join(", "))
			if (provisionSites.length > 0)
				parts.push(provisionSites.map((s) => `${s.via} ${location(s)}`).join(", "))
			const tag = kind === "direct" ? "" : ` [${kind}]`
			summary.push(`  ${names.get(source)} → ${names.get(target)}${tag}  ${parts.join(" ; ")}`)
		}
	}
	if (report.mode === "focus" && report.consumers && report.consumers.length > 0) {
		summary.push("External consumers (" + report.consumers.length + "):")
		for (const consumer of report.consumers) summary.push(`  ${consumer.via} ${location(consumer)}`)
	}
	if (report.mode === "focus" && report.writes && report.writes.length > 0) {
		summary.push(`Writes (${report.writes.length}):`)
		for (const write of report.writes) summary.push(`  ${formatWriteDetail(write)}`)
	}
	if (
		(report.mode === "focus" || report.mode === "writes") &&
		report.sharedTables &&
		report.sharedTables.length > 0
	) {
		summary.push(`Shared tables (${report.sharedTables.length}):`)
		for (const table of report.sharedTables) {
			summary.push(
				`  [${table.classification}] ${table.table} (${table.siteCount} ${table.siteCount === 1 ? "site" : "sites"}, ${table.writerCount} writers across ${table.domains.join(", ")})`,
			)
			for (const writer of table.writers) {
				const sites = writer.writes.map((w) => {
					const prefix = w.source === "raw-sql" ? "raw-sql " : ""
					const helper = w.helper ? ` via ${w.helper}` : ""
					return `${prefix}${w.operation} ${location(w)}${helper}`
				})
				summary.push(`    ${writer.serviceName} (${writer.domain}): ${sites.join(", ")}`)
			}
		}
	}
	return summary.join("\n")
}

export function scoreReport(
	result: AuditInput,
	options?: {
		readonly limit?: number | undefined
		readonly snapshot?: string | undefined
		readonly baseline?: { readonly path: string; readonly report: ScoreReport } | undefined
	},
): ScoreReport {
	const { files, services, consumers, writes, findings, limitations } = reportData(result)
	const report = scoreAudit({ files, services, consumers, writes, findings, limitations }, options)
	if (!options?.baseline) return report
	return {
		...report,
		comparison: compareScoreReports(options.baseline.report, report, options.baseline.path),
	}
}

export function coverageReport(
	{ graph, consumers, factories }: AuditInput,
	baseline: CoverageBaseline = COVERAGE_BASELINE,
): CoverageReport {
	const accesses = [...consumers]
	for (const [index] of graph)
		for (const edge of Graph.outgoingEdges(graph, index)) accesses.push(edgeAt(graph, edge).data)
	return reviewCoverage({ factories, accesses }, baseline)
}

// A clean score says nothing about offenders it does not measure, so they turn "stop" into "review".
export function withCoverage(report: ScoreReport, unscored: CoverageReport) {
	const open = Num.sum(unscored.offenders.length, unscored.failures.length)
	if (open === 0 || report.action !== "stop") return { ...report, unscored }
	const summary = `The scored rules pass, but ${open} ${open === 1 ? "offender remains" : "offenders remain"} outside the score.`
	const check = {
		id: "unscored-offenders" as const,
		label: "Offenders outside the score",
		passed: false,
		actual: `${open} open`,
		target: "0 open",
	}
	return {
		...report,
		unscored,
		action: "review" as const,
		headline: summary,
		stoppingRule: { canAutoStop: false, summary, checks: [...report.stoppingRule.checks, check] },
	}
}

// The exploratory stopping rule tolerates small penalties and gaps in attribution.
// Check each score independently because overall rounds to the nearest point.
export function scoreCheckFailures({ scores, coverage }: ScoreReport): string[] {
	const failures: string[] = []
	for (const axis of ["overall", "hard", "advisory"] as const) {
		if (scores[axis] !== 100) failures.push(`${axis} score is ${scores[axis]}/100 (required 100)`)
	}
	if (coverage.confidence !== "high")
		failures.push(`scan confidence is ${coverage.confidence} (required high)`)
	if (coverage.totalWrites === 0) failures.push("scan found no write sites")
	if (coverage.unattributedWrites > 0) {
		failures.push(`unattributed writes: ${coverage.unattributedWrites} (required 0)`)
		for (const site of coverage.unattributedSample)
			failures.push(`  ${location(site)} ${site.operation} ${site.table}`)
	}
	return failures
}

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))

const readReport = Effect.fn("EffectAudit.readReport")(function* (
	path: string,
	kind: "Baseline" | "Snapshot",
) {
	const fs = yield* FileSystem.FileSystem
	const rawText = yield* fs.readFileString(path).pipe(
		Effect.mapError(
			(error) =>
				new AuditInputError({
					message: `Could not read ${kind.toLowerCase()} ${path}: ${error.message}`,
				}),
		),
	)
	return yield* decodeUnknownJson(rawText).pipe(
		Effect.mapError(
			(error) =>
				new AuditInputError({ message: `${kind} ${path} is not valid JSON: ${error.message}` }),
		),
	)
})

const loadBaselineReport = Effect.fn("EffectAudit.loadBaselineReport")(function* (path: string) {
	const raw = yield* readReport(path, "Baseline")
	const baseline = parseBaselineReport(raw)
	if (!baseline.ok) return yield* new AuditInputError({ message: `Baseline ${path}: ${baseline.message}` })
	return baseline.report
})

// Rebuild only the scanner's inputs to review. Derived findings and table summaries
// are recomputed by the same code as a live scan.
const decodeSnapshot = Schema.decodeUnknownEffect(AuditReportSchema)
export const restoreSnapshot = Effect.fn("EffectAudit.restoreSnapshot")(function* (
	raw: unknown,
	path: string,
) {
	const invalid = (detail: string) =>
		new AuditInputError({ message: `Invalid snapshot ${path}. Use audit:effect --json. ${detail}` })
	const data = yield* decodeSnapshot(raw).pipe(Effect.mapError((error) => invalid(error.message)))
	if (!data.consumers) return yield* invalid("Missing consumers")
	if (data.services.length === 0) return yield* invalid("No Effect keys resolved")
	const graph = Graph.beginMutation(Graph.directed<Service, Access>())
	const ids = new Map<string, Graph.NodeIndex>()
	const provisions: Provision[] = []
	for (const { id, name, key, file, line, implementations } of data.services) {
		if (ids.has(id)) return yield* invalid(`Duplicate service ${id}`)
		ids.set(
			id,
			Graph.addNode(graph, { id, name, key, file, line, implementations: [...implementations] }),
		)
	}
	for (const service of data.services) {
		const source = ids.get(service.id)!
		for (const access of service.accesses) {
			const target = ids.get(access.target)
			if (target === undefined) return yield* invalid(`Unknown target ${access.target}`)
			Graph.addEdge(graph, source, target, access)
		}
		if (!service.provisions) return yield* invalid(`Missing provisions for ${service.id}`)
		for (const provision of service.provisions) {
			if (provision.source !== service.id || !ids.has(provision.target))
				return yield* invalid(`Invalid provision for ${service.id}`)
			provisions.push(provision)
		}
	}
	for (const consumer of data.consumers) {
		if (!ids.has(consumer.target)) return yield* invalid(`Unknown consumer target ${consumer.target}`)
	}
	const writes: Write[] = []
	for (const { callChain, ...write } of data.writes) {
		if (write.owner !== undefined && !ids.has(write.owner))
			return yield* invalid(`Unknown writer ${write.owner}`)
		writes.push({ ...write, ...(callChain ? { callChain: [...callChain] } : undefined) })
	}
	return {
		files: data.files,
		graph: Graph.endMutation(graph),
		consumers: [...data.consumers],
		writes,
		provisions,
		factories: data.factories?.map((factory) => ({ ...factory, usedBy: [...factory.usedBy] })),
	}
})

const loadSnapshot = (path: string) =>
	readReport(path, "Snapshot").pipe(Effect.flatMap((raw) => restoreSnapshot(raw, path)))

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const htmlReport = Effect.fn("EffectAudit.htmlReport")(function* (
	result: Effect.Success<ReturnType<typeof audit>>,
	name: Option.Option<string>,
	served: boolean = false,
) {
	const root = Option.isSome(name)
		? yield* resolveRoot(result.graph, name.value).pipe(
				Effect.map((index) => nodeAt(result.graph, index).id),
			)
		: null
	const fs = yield* FileSystem.FileSystem
	const asset = (file: string) => fs.readFileString(join(import.meta.dirname, "lib", file))
	const template = yield* asset("effect-audit.html")
	const overview = yield* asset("effect-overview.js")
	const css = yield* asset("effect-overview.css")
	const nodes = yield* asset("effect-nodes.js")
	const pickList = yield* asset("pick-list.js")
	const suggest = yield* asset("suggest.js")
	const queries = yield* asset("effect-graph.mjs")
	const mark = yield* asset("../../apps/landing/public/favicon.svg")
	// Only the visual report needs the Git inventory. Include local sources seen by tsrs as well.
	const git = yield* ChildProcessSpawner.ChildProcessSpawner
	const tracked = yield* git
		.string(ChildProcess.make("git", ["ls-files", "-z"]))
		.pipe(Effect.orElseSucceed(() => ""))
	const scanned = new Set(result.sourceFiles)
	const otherFiles = [...new Set(tracked.split("\0"))].filter(
		(file) => file.length > 0 && !scanned.has(file),
	)
	const data = yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
		...reportData(result),
		scanned: result.sourceFiles,
		otherFiles,
		root,
		served,
		scannedAt: yield* Clock.currentTimeMillis,
	})
	// Paths and literal service keys can contain script end tags or replacement patterns.
	return template
		.replace("<!--maple-mark-->", () => mark)
		.replace("/* overview styles */", () => css)
		.replace("/* overview script */", () => overview)
		.replace("/* pick list */", () => pickList)
		.replace("/* suggestions */", () => suggest)
		.replace("/* graph queries */", () => queries)
		.replace("/* node graph */", () => nodes)
		.replace("<!--audit-data-->", () => data.replaceAll("<", "\\u003c"))
})

const scanWorkspace = Effect.fn("EffectAudit.scanWorkspace")(function* (options?: {
	readonly allowEmpty?: boolean
}) {
	const result = yield* audit("tsconfig.effect-audit.json")
	if (!options?.allowEmpty && Graph.nodeCount(result.graph) === 0)
		return yield* new AuditInputError({
			message: "No Effect keys resolved. Check the workspace dependencies and audit config.",
		})
	return result
})

const serveDashboard = Effect.fn("EffectAudit.serveDashboard")(function* (
	name: Option.Option<string>,
	port: number,
) {
	if (port < 0 || port > 65535)
		return yield* new AuditInputError({ message: "Choose a port between 0 and 65535" })
	yield* Console.log("Scanning workspace…")
	const initial = yield* scanWorkspace()
	let snapshot = yield* htmlReport(initial, name, true)
	const rescans = yield* Semaphore.make(1)
	const refresh = Effect.gen(function* () {
		const result = yield* scanWorkspace()
		// A rename or a second service with the same name can invalidate the startup selection.
		const focus = Option.filter(
			name,
			(key) => Graph.findNodes(result.graph, (s) => s.name === key || s.id === key).length === 1,
		)
		snapshot = yield* htmlReport(result, focus, true)
	}).pipe(rescans.withPermits(1))
	const server = yield* NodeHttpServer.make(createServer, { host: "127.0.0.1", port })
	const url = HttpServer.formatAddress(server.address)
	const host = new URL(url).host
	yield* server.serve(
		Effect.gen(function* () {
			const request = yield* HttpServerRequest.HttpServerRequest
			if (request.headers.host !== host) return HttpServerResponse.empty({ status: 403 })
			if (request.method === "POST" && request.url === "/rescan") {
				if (request.headers.origin !== url) return HttpServerResponse.empty({ status: 403 })
				// Keep the last working snapshot available if a local edit breaks the scan.
				return yield* refresh.pipe(
					Effect.match({
						onFailure: (error) => HttpServerResponse.text(error.message, { status: 500 }),
						onSuccess: () => HttpServerResponse.empty(),
					}),
				)
			}
			if (request.url !== "/" || (request.method !== "GET" && request.method !== "HEAD"))
				return HttpServerResponse.empty({ status: 404 })
			return HttpServerResponse.html(snapshot).pipe(
				HttpServerResponse.setHeaders({ "cache-control": "no-store", "x-frame-options": "DENY" }),
			)
		}),
	)
	yield* Console.log("All local users can read this dashboard. Use --html on shared hosts.")
	yield* Console.log("Effect dashboard running at " + url)
	return yield* Effect.never
}, Effect.scoped)

const command = Command.make(
	"audit:effect",
	{
		graph: Flag.Literals("graph", ["split", "cross", "issues", "writes", "all"]).pipe(
			Flag.withDescription(
				"Query the node graph. Add --json for ranked IDs, nodes and read/provision sites",
			),
			Flag.optional,
		),
		focus: Flag.String("focus").pipe(
			Flag.withDescription("Inspect a service and its direct/layer neighborhood by name or file#name"),
			Flag.optional,
		),
		from: Flag.String("from").pipe(
			Flag.withDescription("Caller domain, e.g. backend/alerts"),
			Flag.optional,
		),
		to: Flag.String("to").pipe(
			Flag.withDescription("Destination domain for --graph cross"),
			Flag.optional,
		),
		search: Flag.String("search").pipe(
			Flag.withDescription("Filter callers by key, name, path or table (in --graph writes)"),
			Flag.optional,
		),
		minDeps: Flag.Int("min-deps").pipe(
			Flag.withDescription("Split review dependency threshold (default 8)"),
			Flag.optional,
		),
		minLines: Flag.Int("min-lines").pipe(
			Flag.withDescription("Split review line threshold (default 900)"),
			Flag.optional,
		),
		limit: Flag.Int("limit").pipe(
			Flag.withDescription("Limit ranked matches in --graph or ranked reasons in --score"),
			Flag.optional,
		),
		score: Flag.Boolean("score").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Compute a deterministic architecture score, action signal (continue/review/stop), ranked reasons and stopping rule",
			),
		),
		check: Flag.Boolean("check").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"With --score, require perfect scores, high scan confidence, full attribution of a nonempty set of writes and no new or grown offender outside the score",
			),
		),
		snapshot: Flag.String("snapshot").pipe(
			Flag.withDescription(
				"Read a saved full --json report instead of scanning for --graph, --focus, --tree or --score",
			),
			Flag.optional,
		),
		baseline: Flag.String("baseline").pipe(
			Flag.withDescription(
				"Compare --score against a saved --score --json or --json snapshot to detect improvements and regressions",
			),
			Flag.optional,
		),
		serve: Flag.Boolean("serve").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Serve the dashboard on loopback for all local users. Use --html on shared hosts",
			),
		),
		port: Flag.Int("port").pipe(
			Flag.withDescription("Dashboard port (default 4545, 0 for an available port)"),
			Flag.optional,
		),
		tree: Flag.String("tree").pipe(
			Flag.withDescription("Expand a service by name or file#name"),
			Flag.optional,
		),
		html: Flag.Boolean("html").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Export an interactive codebase map and service graph, optionally focused with --tree",
			),
		),
		json: Flag.Boolean("json").pipe(
			Flag.withDefault(false),
			Flag.withDescription("Export every access site, layer provision, table write and review finding"),
		),
	},
	Effect.fn("EffectAudit.run")(
		function* (flags) {
			const mode = Option.getOrUndefined(flags.graph)
			const focus = Option.getOrUndefined(flags.focus)
			const minDeps = Option.getOrUndefined(flags.minDeps)
			const minLines = Option.getOrUndefined(flags.minLines)
			const limit = Option.getOrUndefined(flags.limit)
			const baselinePath = Option.getOrUndefined(flags.baseline)
			const snapshot = Option.getOrUndefined(flags.snapshot)
			if (
				snapshot !== undefined &&
				(flags.serve ||
					flags.html ||
					(!mode && focus === undefined && !flags.score && Option.isNone(flags.tree)))
			)
				return yield* new AuditInputError({
					message: "--snapshot requires --graph, --focus, --tree or --score",
				})
			const input = () =>
				snapshot === undefined ? scanWorkspace({ allowEmpty: flags.score }) : loadSnapshot(snapshot)
			if (flags.check && !flags.score)
				return yield* new AuditInputError({ message: "--check requires --score" })
			if (baselinePath !== undefined && !flags.score)
				return yield* new AuditInputError({ message: "--baseline requires --score" })
			if (
				flags.score &&
				(mode !== undefined ||
					focus !== undefined ||
					flags.serve ||
					flags.html ||
					Option.isSome(flags.tree) ||
					Option.isSome(flags.port) ||
					Option.isSome(flags.from) ||
					Option.isSome(flags.to) ||
					Option.isSome(flags.search) ||
					minDeps !== undefined ||
					minLines !== undefined)
			)
				return yield* new AuditInputError({
					message: "--score only supports --check, --json, --limit, --snapshot and --baseline",
				})
			if (
				(mode || focus !== undefined) &&
				(flags.serve || flags.html || Option.isSome(flags.tree) || Option.isSome(flags.port))
			)
				return yield* new AuditInputError({
					message: "Graph queries only support text or --json output",
				})
			if (mode && focus !== undefined)
				return yield* new AuditInputError({ message: "Choose either --graph or --focus" })
			if (!mode && (Option.isSome(flags.from) || Option.isSome(flags.search)))
				return yield* new AuditInputError({ message: "--from and --search require --graph" })
			if (!mode && !flags.score && limit !== undefined)
				return yield* new AuditInputError({ message: "--limit requires --graph or --score" })
			if (mode !== "cross" && Option.isSome(flags.to))
				return yield* new AuditInputError({ message: "--to requires --graph cross" })
			if (mode !== "split" && (minDeps !== undefined || minLines !== undefined))
				return yield* new AuditInputError({
					message: "--min-deps and --min-lines require --graph split",
				})
			if ([minDeps, minLines, limit].some((n) => n !== undefined && n < 1))
				return yield* new AuditInputError({ message: "Graph thresholds and limit must be positive" })
			if (flags.score) {
				const baseline =
					baselinePath !== undefined
						? { path: baselinePath, report: yield* loadBaselineReport(baselinePath) }
						: undefined
				const result = yield* input()
				const unscored = coverageReport(result)
				const report = withCoverage(scoreReport(result, { limit, baseline, snapshot }), unscored)
				const output = flags.json
					? yield* encodeReport(report)
					: `${formatScoreReport(report, limit)}\n\n${formatCoverage(unscored)}`
				yield* Console.log(output)
				if (flags.check) {
					const failures = [...scoreCheckFailures(report), ...unscored.failures]
					if (failures.length > 0)
						return yield* new AuditInputError({
							message: `Effect architecture check failed:\n${failures.join("\n")}`,
						})
				}
				return
			}
			if (mode || focus !== undefined) {
				const result = yield* input()
				const report = yield* graphReport(result, {
					mode: mode ?? "all",
					focus,
					minDeps,
					minLines,
					limit,
					from: Option.getOrUndefined(flags.from),
					to: Option.getOrUndefined(flags.to),
					search: Option.getOrUndefined(flags.search),
				})
				const output = flags.json ? yield* encodeReport(report) : formatGraph(report)
				return yield* Console.log(output)
			}
			if (flags.serve && (flags.html || flags.json))
				return yield* new AuditInputError({ message: "Choose either --serve, --html or --json" })
			if (flags.serve)
				return yield* serveDashboard(
					flags.tree,
					Option.getOrElse(flags.port, () => 4545),
				)
			if (Option.isSome(flags.port))
				return yield* new AuditInputError({ message: "--port requires --serve" })
			if (flags.html && flags.json)
				return yield* new AuditInputError({ message: "Choose either --html or --json" })
			if (Option.isSome(flags.tree) && flags.json)
				return yield* new AuditInputError({ message: "Choose either --tree or --json" })
			if (!flags.html && Option.isSome(flags.tree)) {
				const { graph } = yield* input()
				return yield* tree(graph, flags.tree.value).pipe(Effect.flatMap(Console.log))
			}
			const result = yield* scanWorkspace()
			const { graph, files } = result
			if (flags.html) return yield* htmlReport(result, flags.tree).pipe(Effect.flatMap(Console.log))
			const report = jsonReport(result)
			const { findings } = report
			if (flags.json) return yield* encodeReport(report).pipe(Effect.flatMap(Console.log))
			let edges = 0
			for (const [nodeIdx] of graph) edges = Num.sum(edges, Graph.successors(graph, nodeIdx).length)
			const reviewTables = report.sharedTables.filter((t) => t.severity === "review")
			const violationTables = report.sharedTables.filter((t) => t.severity === "violation")
			const lines = [
				`${files} source files, ${Graph.nodeCount(graph)} Effect keys, ${edges} service dependencies. ${findings.length} review candidates.`,
			]
			if (report.provisionOnlyLinkCount > 0 || report.sharedTables.length > 0) {
				const crossCount = reviewTables.filter(
					(t) => t.classification === "cross-domain-review",
				).length
				const sameCount = reviewTables.filter((t) => t.classification === "same-domain-review").length
				const unattributed = report.limitations.unattributedWrites
				lines.push(
					`Additional evidence: ${report.provisionOnlyLinkCount} layer-provision-only links, ${report.sharedTables.length} multi-writer tables (${violationTables.length} repository violations, ${crossCount} cross-domain review, ${sameCount} same-domain collaborators), ${unattributed} unattributed writes.`,
				)
			}
			if (findings.length > 0) {
				lines.push("")
				for (const f of findings) lines.push(`[${f.rule}] ${location(f)}  ${f.message}`)
			}
			if (reviewTables.length > 0) {
				lines.push("")
				lines.push("Multi-writer tables (review evidence; run --graph writes for full details):")
				for (const t of reviewTables.slice(0, 12)) {
					lines.push(
						`  [${t.classification}] ${t.table} — ${t.writers.map((w) => w.serviceName).join(", ")}`,
					)
				}
				if (reviewTables.length > 12) {
					lines.push(`  … and ${Num.subtract(reviewTables.length, 12)} more`)
				}
			}
			yield* Console.log(lines.join("\n"))
		},
		Effect.mapError((error) => new CliError.UserError({ cause: error, userMessage: error.message })),
	),
).pipe(Command.withDescription("Inspect Maple's Effect service graph and storage boundaries"))

if (import.meta.main) {
	Command.run(command, { version: "1.0.0" }).pipe(
		Effect.provide(NodeServices.layer),
		NodeRuntime.runMain({ disableErrorReporting: true }),
	)
}
