import { createServer } from "node:http"
import { join } from "node:path"
import { NodeHttpServer, NodeRuntime, NodeServices } from "@effect/platform-node"
import { Clock, Console, Effect, FileSystem, Graph, Number as Num, Option, Schema } from "effect"
import { CliError, Command, Flag } from "effect/cli"
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { type GraphQuery, indexGraph, queryGraph } from "./lib/effect-graph.mjs"
import { audit, type Audit, type Site, type Write } from "./lib/effect-audit-scan.ts"

const location = (site: Site) => `${site.file}:${site.line}`
const isRepository = (name: string) => /(?:Repository|Repo|Store)$/.test(name)
// These indices come from the same immutable graph.
const nodeAt = (graph: Audit["graph"], index: Graph.NodeIndex) =>
	Option.getOrThrow(Graph.getNode(graph, index))
const edgeAt = (graph: Audit["graph"], index: Graph.EdgeIndex) =>
	Option.getOrThrow(Graph.getEdge(graph, index))

interface Finding extends Site {
	rule: string
	message: string
}

// Keep the service identity alongside each finding for navigation, including same-named keys.
function collectFindings({ graph, consumers, writes }: Audit) {
	const findings: (Finding & { serviceId: string })[] = []
	const byId = new Map(Array.from(graph, ([, service]) => [service.id, service]))
	function report(rule: string, serviceId: string, { file, line }: Site, message: string) {
		findings.push({ rule, serviceId, file, line, message })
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
					)
			}
		}
	}

	// Overlapping writes are stronger evidence than sharing a database connection.
	const repositoryWrites = new Map<string, Write>()
	for (const write of writes) {
		if (
			write.owner &&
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
		const key = `${write.owner}#${write.table}`
		if (seen.has(key)) continue
		seen.add(key)
		const caller = byId.get(write.owner)?.name
		report(
			"shared-write",
			write.owner,
			write,
			`${caller} calls ${write.operation} on ${write.table}. ${byId.get(other.owner)?.name} also writes it at ${location(other)}.`,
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

export function review(result: Audit): Finding[] {
	return collectFindings(result).map(({ rule, file, line, message }) => ({ rule, file, line, message }))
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

export function jsonReport({ files, graph, consumers, writes }: Audit, findings: Finding[]) {
	const services = Array.from(graph, ([index, service]) => ({
		...service,
		accesses: Graph.outgoingEdges(graph, index).map((edge) => edgeAt(graph, edge).data),
	}))
	return { files, services, consumers, writes, findings }
}

export const graphReport = Effect.fn("EffectAudit.graphReport")(function* (result: Audit, query: GraphQuery) {
	const findings = collectFindings(result)
	const { services, files, consumers, writes } = jsonReport(result, findings)
	const index = indexGraph(services, findings)
	const focus =
		query.focus === undefined
			? undefined
			: yield* resolveRoot(result.graph, query.focus).pipe(
					Effect.map((index) => nodeAt(result.graph, index).id),
				)
	const { results, connections, total } = queryGraph(index, { ...query, focus })
	const included = new Set([...results, ...connections.flatMap((e) => [e.source, e.target])])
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
			largest: s.largest ?? null,
			findings: s.issues,
		})),
		edges: connections.map(({ source, target, sites, cross }) => ({
			source: source.id,
			target: target.id,
			cross,
			sites: sites.map(({ file, line, via }) => ({ file, line, via })),
		})),
		...(focus
			? {
					consumers: consumers.filter((access) => access.target === focus),
					writes: writes.filter((write) => write.owner === focus),
				}
			: undefined),
	}
})

function formatGraph(report: Effect.Success<ReturnType<typeof graphReport>>) {
	const summary = [
		`${report.matches.length} of ${report.totalMatches} matches, ${report.nodes.length} nodes, ${report.edges.length} links`,
	]
	const names = new Map(report.nodes.map((s) => [s.id, s.name]))
	for (const s of report.nodes.slice(0, report.matches.length)) {
		summary.push(
			`${s.id}  ${s.dependencies} deps · ${s.callers} ${s.callers === 1 ? "caller" : "callers"} · ${s.largest?.lines ?? "—"} lines`,
		)
		for (const issue of s.findings) summary.push(`  [${issue.rule}] ${location(issue)}  ${issue.message}`)
	}
	if (report.mode === "focus" || report.mode === "cross") {
		for (const { source, target, sites } of report.edges) {
			summary.push(`  ${names.get(source)} → ${names.get(target)}  ${sites.map(location).join(", ")}`)
		}
	}
	return summary.join("\n")
}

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
		...jsonReport(result, collectFindings(result)),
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
		.replace("/* graph queries */", () => queries)
		.replace("/* node graph */", () => nodes)
		.replace("<!--audit-data-->", () => data.replaceAll("<", "\\u003c"))
})

const scanWorkspace = Effect.fn("EffectAudit.scanWorkspace")(function* () {
	const result = yield* audit("tsconfig.effect-audit.json")
	if (Graph.nodeCount(result.graph) === 0)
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
	const scan = scanWorkspace().pipe(Effect.flatMap((result) => htmlReport(result, name, true)))
	yield* Console.log("Scanning workspace…")
	let snapshot = yield* scan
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
				return yield* scan.pipe(
					Effect.match({
						onFailure: (error) => HttpServerResponse.text(error.message, { status: 500 }),
						onSuccess: (html) => {
							snapshot = html
							return HttpServerResponse.empty()
						},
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
	yield* Console.log("Effect dashboard running at " + url)
	return yield* Effect.never
}, Effect.scoped)

const command = Command.make(
	"audit:effect",
	{
		graph: Flag.Literals("graph", ["split", "cross", "issues", "all"]).pipe(
			Flag.withDescription("Query the node graph. Add --json for ranked IDs, nodes and read sites"),
			Flag.optional,
		),
		focus: Flag.String("focus").pipe(
			Flag.withDescription("Inspect a service and its direct neighborhood by name or file#name"),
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
			Flag.withDescription("Filter callers by key, name or path"),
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
			Flag.withDescription("Limit ranked matches, retaining linked nodes"),
			Flag.optional,
		),
		serve: Flag.Boolean("serve").pipe(
			Flag.withDefault(false),
			Flag.withDescription("Start the local Effect dashboard"),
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
			Flag.withDescription("Export every access site and review finding"),
		),
	},
	Effect.fn("EffectAudit.run")(
		function* (flags) {
			const mode = Option.getOrUndefined(flags.graph)
			const focus = Option.getOrUndefined(flags.focus)
			const minDeps = Option.getOrUndefined(flags.minDeps)
			const minLines = Option.getOrUndefined(flags.minLines)
			const limit = Option.getOrUndefined(flags.limit)
			if (
				(mode || focus !== undefined) &&
				(flags.serve || flags.html || Option.isSome(flags.tree) || Option.isSome(flags.port))
			)
				return yield* new AuditInputError({
					message: "Graph queries only support text or --json output",
				})
			if (mode && focus !== undefined)
				return yield* new AuditInputError({ message: "Choose either --graph or --focus" })
			if (!mode && (Option.isSome(flags.from) || Option.isSome(flags.search) || limit !== undefined))
				return yield* new AuditInputError({ message: "--from, --search and --limit require --graph" })
			if (mode !== "cross" && Option.isSome(flags.to))
				return yield* new AuditInputError({ message: "--to requires --graph cross" })
			if (mode !== "split" && (minDeps !== undefined || minLines !== undefined))
				return yield* new AuditInputError({
					message: "--min-deps and --min-lines require --graph split",
				})
			if ([minDeps, minLines, limit].some((n) => n !== undefined && n < 1))
				return yield* new AuditInputError({ message: "Graph thresholds and limit must be positive" })
			if (mode || focus !== undefined) {
				const result = yield* scanWorkspace()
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
			const result = yield* scanWorkspace()
			const { graph, files } = result
			if (flags.html) return yield* htmlReport(result, flags.tree).pipe(Effect.flatMap(Console.log))
			if (Option.isSome(flags.tree))
				return yield* tree(graph, flags.tree.value).pipe(Effect.flatMap(Console.log))
			const findings = review(result)
			if (flags.json)
				return yield* encodeReport(jsonReport(result, findings)).pipe(Effect.flatMap(Console.log))
			let edges = 0
			for (const [index] of graph) edges = Num.sum(edges, Graph.successors(graph, index).length)
			yield* Console.log(
				[
					`${files} source files, ${Graph.nodeCount(graph)} Effect keys, ${edges} service dependencies. ${findings.length} review candidates.\n`,
					...findings.map((f) => `[${f.rule}] ${location(f)}  ${f.message}`),
				].join("\n"),
			)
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
