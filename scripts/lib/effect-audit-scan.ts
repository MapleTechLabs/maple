import { relative, sep } from "node:path"
import { Effect, Graph, Number as Num, Option, Schema } from "effect"
import * as ts from "tsrs/ast"
import { API, SymbolFlags, type Project } from "tsrs/sync"

export interface Site {
	file: string
	line: number
}

export interface Access extends Site {
	target: string
	via: string
}

export interface Write extends Site {
	table: string
	operation: string
	owner?: string
}

export interface Service extends Site {
	id: string
	name: string
	key: string
	implementations: (Site & { lines: number })[]
}

// Git and the audit rules use forward slashes. On POSIX a backslash can be part of a filename.
export function auditPath(file: string, separator = sep) {
	return separator === "/" ? file : file.replaceAll(separator, "/")
}

const workspacePath = (file: string) => auditPath(relative(process.cwd(), file))

function site(node: ts.Node): Site {
	const source = node.getSourceFile()
	return {
		file: workspacePath(source.fileName),
		line: Num.increment(source.getLineAndCharacterOfPosition(node.getStart()).line),
	}
}

function walk(node: ts.Node, visit: (node: ts.Node) => void) {
	visit(node)
	node.forEachChild((child) => walk(child, visit))
}

function ancestorOf(node: ts.Node, match: (node: ts.Node) => boolean) {
	for (let current = node; !ts.isSourceFile(current); current = current.parent) {
		if (match(current)) return current
	}
	return undefined
}

function scan({ parsedCommandLine: { fileNames: rootFiles }, checker, program }: Project) {
	const graph = Graph.beginMutation(Graph.directed<Service, Access>())
	const services = new Map<ts.Node, Graph.NodeIndex>()
	const serviceAt = (index: Graph.NodeIndex) => Option.getOrThrow(Graph.getNode(graph, index))
	const owners = new Map<ts.Node, Set<Graph.NodeIndex>>()
	const layers: ts.CallExpression[] = []
	const reads: { node: ts.Node; ref: ts.Expression; via: string }[] = []
	const consumers: Access[] = []
	const mutations: ts.CallExpression[] = []
	const writes: Write[] = []

	function declaration(ref: ts.Node) {
		const symbol = ts.isShorthandPropertyAssignment(ref)
			? checker.getShorthandAssignmentValueSymbol(ref)
			: checker.getSymbolAtLocation(ts.isPropertyAccessExpression(ref) ? ref.name : ref)
		if (!symbol) return
		const target = (symbol.flags & SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol
		return target.valueDeclaration?.resolve()
	}

	function importedModule(receiver: ts.Expression) {
		if (!ts.isIdentifier(receiver)) return
		const binding = checker.getSymbolAtLocation(receiver)?.declarations[0]?.resolve()
		if (!binding || !(ts.isNamespaceImport(binding) || ts.isImportSpecifier(binding))) return
		const statement = ancestorOf(binding, ts.isImportDeclaration)
		if (
			!statement ||
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier)
		)
			return
		const source = statement.moduleSpecifier.text
		if (ts.isNamespaceImport(binding)) return source
		return source === "effect" ? "effect/" + (binding.propertyName ?? binding.name).text : undefined
	}

	// Track the actual factory, including hoisted make values and separate live layers.
	function implement(service: Graph.NodeIndex, factory: ts.Node) {
		let body = factory
		if (
			ts.isIdentifier(factory) ||
			ts.isShorthandPropertyAssignment(factory) ||
			ts.isCallExpression(factory)
		) {
			const def = declaration(ts.isCallExpression(factory) ? factory.expression : factory)
			if (def && ts.isVariableDeclaration(def) && def.initializer) body = def.initializer
			if (def && ts.isFunctionDeclaration(def) && def.body) body = def.body
		}
		const providers = owners.get(body) ?? new Set<Graph.NodeIndex>()
		if (providers.has(service)) return
		providers.add(service)
		owners.set(body, providers)
		const start = site(body)
		const end = Num.increment(body.getSourceFile().getLineAndCharacterOfPosition(body.end).line)
		const lines = Num.increment(Num.subtract(end, start.line))
		serviceAt(service).implementations.push({ ...start, lines })
	}

	function register(node: ts.ClassDeclaration | ts.VariableDeclaration, call: ts.CallExpression) {
		const callee = ts.isCallExpression(call.expression) ? call.expression.expression : call.expression
		const key = call.arguments[0]
		if (!node.name || !key || !(ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key)))
			return
		if (ts.isPropertyAccessExpression(callee) && !["Reference", "Service"].includes(callee.name.text))
			return
		const name = node.name.getText()
		const def = declaration(callee)
		if (
			!def ||
			!ts.isVariableDeclaration(def) ||
			!["Service", "Reference"].includes(def.name.getText()) ||
			!/\/effect\/dist\/Context\.d\.ts$/i.test(auditPath(def.getSourceFile().fileName))
		)
			return
		const start = site(node)
		const service = Graph.addNode(graph, {
			...start,
			id: `${start.file}#${name}`,
			name,
			key: key.text,
			implementations: [],
		})
		services.set(node, service)
		const options = call.arguments[1]
		if (options && ts.isObjectLiteralExpression(options)) {
			const make = options.properties.find(
				(p) => !ts.isSpreadAssignment(p) && p.name?.getText() === "make",
			)
			if (make) implement(service, ts.isPropertyAssignment(make) ? make.initializer : make)
		}
		// Layer.effect(this, this.make) reuses the factory declared on the service.
		if (ts.isClassDeclaration(node)) {
			for (const member of node.members) {
				if (
					ts.isPropertyDeclaration(member) &&
					member.name.getText() === "make" &&
					member.modifiers?.some(ts.isStaticKeyword) &&
					member.initializer
				)
					implement(service, member.initializer)
			}
		}
	}

	function read(node: ts.Node, ref: ts.Expression | undefined, via: string) {
		if (!ref) return
		while (
			ts.isParenthesizedExpression(ref) ||
			ts.isAssertionExpression(ref) ||
			ts.isNonNullExpression(ref) ||
			ts.isSatisfiesExpression(ref)
		)
			ref = ref.expression
		if (ts.isPropertyAccessExpression(ref) && ref.name.text === "make") {
			reads.push({ node, ref: ref.expression, via: "make" })
		} else if (ts.isIdentifier(ref) || ts.isPropertyAccessExpression(ref)) {
			reads.push({ node, ref, via })
		}
	}

	for (const file of rootFiles.toSorted()) {
		const source = program.getSourceFile(file)
		if (!source) throw new Error("Missing source file " + file)
		walk(source, (node) => {
			if (ts.isClassDeclaration(node)) {
				const heritage = node.heritageClauses?.[0]?.types[0]
				if (
					heritage &&
					ts.isExpressionWithTypeArguments(heritage) &&
					ts.isCallExpression(heritage.expression)
				)
					register(node, heritage.expression)
			}
			if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer)) {
				register(node, node.initializer)
			}
			if (ts.isYieldExpression(node) && node.asteriskToken) read(node, node.expression, "yield*")
			if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return
			const { expression: receiver, name } = node.expression
			switch (name.text) {
				case "insertInto":
				case "update":
				case "deleteFrom":
					if (importedModule(receiver) === "@maple-dev/effect-orm/postgres") mutations.push(node)
					break
				case "effect":
				case "succeed":
					if (importedModule(receiver) === "effect/Layer") layers.push(node)
					break
				case "use":
				case "useSync":
				case "pipe":
					read(node, receiver, name.text)
					break
				case "service":
				case "serviceOption":
					if (importedModule(receiver) === "effect/Effect") read(node, node.arguments[0], name.text)
					break
				case "get":
				case "getOption":
					if (importedModule(receiver) === "effect/Context")
						read(node, node.arguments.at(-1), name.text)
			}
		})
	}

	for (const layer of layers) {
		const tag = layer.arguments[0]
		const factory =
			layer.arguments[1] ??
			(ts.isCallExpression(layer.parent) && layer.parent.expression === layer
				? layer.parent.arguments[0]
				: undefined)
		if (!tag || !factory || (ts.isPropertyAccessExpression(factory) && factory.name.text === "make"))
			continue
		const def =
			tag.kind === ts.SyntaxKind.ThisKeyword
				? ancestorOf(layer, ts.isClassDeclaration)
				: declaration(tag)
		const owner = def && services.get(def)
		if (owner !== undefined) implement(owner, factory)
	}
	function ownersOf(node: ts.Node) {
		const body = ancestorOf(node, (ancestor) => owners.has(ancestor))
		return body && owners.get(body)
	}
	for (const call of mutations) {
		const table = call.arguments[0]
		if (!table || !ts.isPropertyAccessExpression(call.expression)) continue
		const def = declaration(table)
		if (
			!def ||
			!ts.isVariableDeclaration(def) ||
			!auditPath(def.getSourceFile().fileName).includes("/packages/db/src/tables/")
		)
			continue
		const write = { ...site(call), table: def.name.getText(), operation: call.expression.name.text }
		const callers = ownersOf(call)
		if (callers) {
			for (const owner of callers) writes.push({ ...write, owner: serviceAt(owner).id })
		} else writes.push(write)
	}
	for (const { node, ref, via } of reads) {
		const def = declaration(ref)
		const target = def && services.get(def)
		if (target === undefined) continue
		const access = { ...site(node), target: serviceAt(target).id, via }
		const callers = ownersOf(node)
		if (callers) {
			for (const owner of callers) Graph.addEdge(graph, owner, target, access)
		} else consumers.push(access)
	}
	return { files: rootFiles.length, graph: Graph.endMutation(graph), consumers, writes }
}

export type Audit = ReturnType<typeof scan>

export class CompilerError extends Schema.TaggedError<CompilerError>()("CompilerError", {
	message: Schema.String,
}) {}

function compilerCall<A>(operation: string, run: () => A) {
	return Effect.try({
		try: run,
		catch: (error) =>
			new CompilerError({
				message: `tsrs failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`,
			}),
	})
}

// Closing the tsrs API also releases the snapshot and its remote AST nodes.
export const audit = (config: string) =>
	Effect.acquireUseRelease(
		compilerCall("start", () => new API()),
		(api) =>
			compilerCall("scan " + config, () => {
				const project = api.createSnapshot({ openProjects: [config] }).getConfiguredProject(config)
				if (!project) throw new Error("Could not load " + config)
				return {
					...scan(project),
					sourceFiles: project.parsedCommandLine.fileNames.map(workspacePath),
				}
			}),
		(api) => compilerCall("close", () => api.close()),
	)
