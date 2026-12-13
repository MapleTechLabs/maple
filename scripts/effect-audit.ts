import { NodeRuntime, NodeServices } from "@effect/platform-node"
import { Console, Effect, Graph, Number as Num, Option, Schema } from "effect"
import { CliError, Command, Flag } from "effect/cli"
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

export function review({ graph, consumers, writes }: Audit) {
	const findings: Finding[] = []
	const byId = new Map(Array.from(graph, ([, service]) => [service.id, service]))
	function report(rule: string, { file, line }: Site, message: string) {
		findings.push({ rule, file, line, message })
	}

	for (const access of consumers) {
		const target = byId.get(access.target)
		if (!target || !/^apps\/[^/]+\/src\/(routes|mcp|handlers)\//.test(access.file)) continue
		if (target.name === "Database" || isRepository(target.name)) {
			report(
				"direct-storage",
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

export const tree = Effect.fn("EffectAudit.tree")(function* (graph: Audit["graph"], name: string) {
	const matches = Graph.findNodes(graph, (service) => service.name === name || service.id === name)
	const root = matches[0]
	if (root === undefined) return yield* new AuditInputError({ message: "Unknown service " + name })
	if (matches.length > 1) {
		const ids = matches.map((index) => nodeAt(graph, index).id)
		return yield* new AuditInputError({ message: "Choose a qualified service ID from " + ids.join(", ") })
	}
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

const command = Command.make(
	"audit:effect",
	{
		tree: Flag.String("tree").pipe(
			Flag.withDescription("Expand a service by name or file#name"),
			Flag.optional,
		),
		json: Flag.Boolean("json").pipe(
			Flag.withDefault(false),
			Flag.withDescription("Export every access site and review finding"),
		),
	},
	Effect.fn("EffectAudit.run")(
		function* (flags) {
			if (Option.isSome(flags.tree) && flags.json)
				return yield* new AuditInputError({ message: "Choose either --tree or --json" })
			const result = yield* audit("tsconfig.effect-audit.json")
			const { graph, files } = result
			if (Graph.nodeCount(graph) === 0)
				return yield* new AuditInputError({
					message: "No Effect keys resolved. Check the workspace dependencies and audit config.",
				})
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
