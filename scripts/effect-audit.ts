import { join } from "node:path"
import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, FileSystem, Graph, Number as Num, Option, Schema } from "effect"
import { CliError, Command, Flag } from "effect/cli"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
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

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

const htmlReport = Effect.fn("EffectAudit.htmlReport")(function* (
	result: Effect.Success<ReturnType<typeof audit>>,
	name: Option.Option<string>,
) {
	const root = Option.isSome(name)
		? yield* resolveRoot(result.graph, name.value).pipe(
				Effect.map((index) => nodeAt(result.graph, index).id),
			)
		: null
	const fs = yield* FileSystem.FileSystem
	const template = yield* fs.readFileString(join(import.meta.dirname, "lib", "effect-audit.html"))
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
	})
	// Paths and literal service keys can contain script end tags or replacement patterns.
	return template.replace("<!--audit-data-->", () => data.replaceAll("<", "\\u003c"))
})

const command = Command.make(
	"audit:effect",
	{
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
			if (flags.html && flags.json)
				return yield* new AuditInputError({ message: "Choose either --html or --json" })
			if (Option.isSome(flags.tree) && flags.json)
				return yield* new AuditInputError({ message: "Choose either --tree or --json" })
			const result = yield* audit("tsconfig.effect-audit.json")
			const { graph, files } = result
			if (Graph.nodeCount(graph) === 0)
				return yield* new AuditInputError({
					message: "No Effect keys resolved. Check the workspace dependencies and audit config.",
				})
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
