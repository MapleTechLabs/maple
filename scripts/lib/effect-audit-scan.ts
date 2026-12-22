import { relative, sep } from "node:path"
import { Effect, Graph, Number as Num, Option, Schema } from "effect"
import * as ts from "tsrs/ast"
import { API, SymbolFlags, type Project, type Symbol as CompilerSymbol, type Type } from "tsrs/sync"

import { LARGE_FACTORY_LINES } from "./effect-coverage.ts"

export const MAX_HELPER_DEPTH = 6
export const MAX_LAYER_DEPTH = 16

export interface Site {
	file: string
	line: number
}

export interface Access extends Site {
	target: string
	via: string
}

export interface Provision extends Site {
	source: string
	target: string
	via: "Layer.provide" | "Layer.provideMerge"
}

export interface Write extends Site {
	offset?: number
	table: string
	operation: string
	owner?: string
	source?: "orm" | "raw-sql"
	helper?: string
	callChain?: Site[]
}

export interface Service extends Site {
	id: string
	name: string
	key: string
	implementations: (Site & { lines: number })[]
}

/** A top-level factory that implements no service itself. */
export interface Factory extends Site {
	id: string
	name: string
	lines: number
	/** Services that reach it through static helper calls. */
	usedBy: string[]
}

const FACTORY_SCOPE = /^(?:packages\/backend-(?!testing\/)[^/]+|apps\/(?:api|ai|alerting|pollers))\/src\//

// Git and the audit rules use forward slashes. On POSIX a backslash can be part of a filename.
export function auditPath(file: string, separator = sep) {
	return separator === "/" ? file : file.replaceAll(separator, "/")
}

const workspacePath = (file: string) => auditPath(relative(process.cwd(), file))

function lineCount(node: ts.Node) {
	const source = node.getSourceFile()
	const start = source.getLineAndCharacterOfPosition(node.getStart()).line
	return Num.increment(Num.subtract(source.getLineAndCharacterOfPosition(node.end).line, start))
}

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

function unwrapExpression(expr: ts.Expression): ts.Expression {
	let current = expr
	while (
		ts.isParenthesizedExpression(current) ||
		ts.isAssertionExpression(current) ||
		ts.isNonNullExpression(current) ||
		ts.isSatisfiesExpression(current)
	) {
		current = current.expression
	}
	return current
}

function isStaticString(
	node: ts.Node | undefined,
): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral {
	return Boolean(node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)))
}

// Blank non-code spans without shifting source positions, including newlines.
function maskSqlCommentsAndStrings(sql: string) {
	const chars = sql.split("")
	const dollar = /\$(?:[a-z_][a-z0-9_]*)?\$/iy
	let i = 0
	while (i < sql.length) {
		const start = i
		if (sql.startsWith("--", i)) {
			const end = sql.indexOf("\n", i)
			i = end === -1 ? sql.length : end
		} else if (sql.startsWith("/*", i)) {
			let depth = 1
			i = Num.sum(i, 2)
			while (i < sql.length && depth > 0) {
				if (sql.startsWith("/*", i)) {
					depth = Num.increment(depth)
					i = Num.sum(i, 2)
				} else if (sql.startsWith("*/", i)) {
					depth = Num.decrement(depth)
					i = Num.sum(i, 2)
				} else i = Num.increment(i)
			}
		} else if (sql[i] === "'" || sql[i] === '"') {
			const quote = sql[i]
			i = Num.increment(i)
			while (i < sql.length) {
				const ch = sql[i]
				i = Num.increment(i)
				if (ch !== quote) continue
				if (sql[i] !== quote) break
				i = Num.increment(i)
			}
			// Keep simple quoted table names visible to the DML patterns. Other
			// identifiers may contain SQL keywords, comment markers or dollar tags.
			if (quote === '"' && /^"[a-z_][a-z0-9_]*"$/iu.test(sql.slice(start, i))) continue
		} else {
			dollar.lastIndex = i
			const delimiter =
				sql[i] === "$" && !/[\w$]/.test(sql[Num.decrement(i)] ?? "")
					? dollar.exec(sql)?.[0]
					: undefined
			if (!delimiter) {
				i = Num.increment(i)
				continue
			}
			const end = sql.indexOf(delimiter, Num.sum(i, delimiter.length))
			i = end === -1 ? sql.length : Num.sum(end, delimiter.length)
		}
		for (let j = start; j < i; j = Num.increment(j)) {
			if (chars[j] !== "\n") chars[j] = " "
		}
	}
	return chars.join("")
}

interface RawSqlMatch {
	offset: number
	operation: "insertInto" | "update" | "deleteFrom"
	table: string
	line: number
}

function extractRawSqlWrites(template: ts.TemplateLiteral, sqlTables: Map<string, string>): RawSqlMatch[] {
	const source = template.getSourceFile()
	const chunks: { combinedStart: number; sourceStart: number; length: number }[] = []
	const parts: string[] = []
	let combinedLength = 0

	function pushChunk(text: string, sourceStart: number) {
		chunks.push({ combinedStart: combinedLength, sourceStart, length: text.length })
		parts.push(text)
		combinedLength = Num.sum(combinedLength, text.length)
	}

	function pushSlice(sourceStart: number, sourceEnd: number) {
		pushChunk(source.text.slice(sourceStart, sourceEnd), sourceStart)
	}

	if (ts.isNoSubstitutionTemplateLiteral(template)) {
		pushSlice(Num.increment(template.getStart()), Num.decrement(template.end))
	} else {
		pushSlice(Num.increment(template.head.getStart()), Num.subtract(template.head.end, 2))
		for (const span of template.templateSpans) {
			pushChunk(" __EXPR__ ", span.expression.getStart())
			const tailDelta = ts.isTemplateTail(span.literal) ? 1 : 2
			pushSlice(Num.increment(span.literal.getStart()), Num.subtract(span.literal.end, tailDelta))
		}
	}

	const masked = maskSqlCommentsAndStrings(parts.join(""))
	const sourceOffset = (offset: number) => {
		for (let i = Num.decrement(chunks.length); i >= 0; i = Num.decrement(i)) {
			const chunk = chunks[i]
			if (chunk && offset >= chunk.combinedStart) {
				const delta = Num.min(Num.subtract(offset, chunk.combinedStart), chunk.length)
				return Num.sum(chunk.sourceStart, delta)
			}
		}
		return template.getStart()
	}

	const matches: RawSqlMatch[] = []
	function record(operation: RawSqlMatch["operation"], rawTable: string | undefined, offset: number) {
		if (!rawTable) return
		const table = sqlTables.get(rawTable.toLowerCase())
		if (!table) return
		const position = sourceOffset(offset)
		matches.push({
			operation,
			table,
			offset: position,
			line: Num.increment(source.getLineAndCharacterOfPosition(position).line),
		})
	}

	const insertRe =
		/(?<![\w$])insert\s+into\s+(?:only\s+)?(?:(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?)(?![\w$.])/gi
	for (const match of masked.matchAll(insertRe)) {
		record("insertInto", match[1], match.index)
	}

	const deleteRe =
		/(?<![\w$])delete\s+from\s+(?:only\s+)?(?:(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?)(?![\w$.])/gi
	for (const match of masked.matchAll(deleteRe)) {
		record("deleteFrom", match[1], match.index)
	}

	// PostgreSQL UPDATE statements always target a table (with optional alias) followed by SET.
	// Guard against `ON CONFLICT ... DO UPDATE SET` and `SELECT ... FOR UPDATE`.
	const updateRe =
		/(?<![\w$])update\s+(?:only\s+)?(?:(?:"?public"?\.)?"?([a-z_][a-z0-9_]*)"?)(?:\s+(?:as\s+)?(?!(?:set|where|from|values|returning|on)\b)[a-z_][a-z0-9_]*)?\s+set(?![\w$])/gi
	for (const match of masked.matchAll(updateRe)) {
		const before = masked.slice(0, match.index).trimEnd()
		if (/(?<![\w$])(?:do|for|before|after|on)$/i.test(before)) continue
		record("update", match[1], match.index)
	}

	return matches
}

const EFFECT_CALLBACK_METHODS = new Set([
	"flatMap",
	"andThen",
	"tap",
	"tapError",
	"forEach",
	"map",
	"catch",
	"catchAll",
	"catchTag",
	"ensuring",
	"onExit",
	"onInterrupt",
	"acquireRelease",
	"scoped",
	"fork",
	"forkDaemon",
	"forkScoped",
	"retry",
	"repeat",
	"race",
	"filterMap",
	"reduce",
	"mapEffect",
	"transaction",
	"execute",
	"run",
	"pipe",
])

interface HelperCallSite {
	call: ts.Node
	target: ts.Node
	site: Site
}

interface RawMutation extends Site {
	offset: number
	node: ts.Node
	table: string
	operation: string
	source: "orm" | "raw-sql"
}

interface LayerComponent {
	owner: Graph.NodeIndex
	remainingReq: Set<Graph.NodeIndex>
}

interface LayerDecomposition {
	provided: Set<Graph.NodeIndex>
	components: LayerComponent[]
}

function cloneDecomposition(d: LayerDecomposition): LayerDecomposition {
	return {
		provided: new Set(d.provided),
		components: d.components.map((c) => ({
			owner: c.owner,
			remainingReq: new Set(c.remainingReq),
		})),
	}
}

function mergeDecompositions(items: LayerDecomposition[]): LayerDecomposition {
	const provided = new Set<Graph.NodeIndex>()
	const components: LayerComponent[] = []
	for (const item of items) {
		for (const p of item.provided) provided.add(p)
		for (const c of item.components) {
			components.push({ owner: c.owner, remainingReq: new Set(c.remainingReq) })
		}
	}
	return { provided, components }
}

function scan(
	{ parsedCommandLine: { fileNames: rootFiles }, checker, program }: Project,
	largeFactoryLines: number,
) {
	const graph = Graph.beginMutation(Graph.directed<Service, Access>())
	const services = new Map<ts.Node, Graph.NodeIndex>()
	const serviceAt = (index: Graph.NodeIndex) => Option.getOrThrow(Graph.getNode(graph, index))
	const owners = new Map<ts.Node, Set<Graph.NodeIndex>>()
	const layers: ts.CallExpression[] = []
	const reads: { node: ts.Node; ref: ts.Expression; via: string }[] = []
	const consumers: Access[] = []
	const ormMutations: ts.CallExpression[] = []
	const rawSqlTemplates: ts.TaggedTemplateExpression[] = []
	const sqlTables = new Map<string, string>()
	const helperCalls: HelperCallSite[] = []
	const layerProvisionRoots: ts.CallExpression[] = []
	const writes: Write[] = []
	const provisions: Provision[] = []

	// Every call can be a helper. Resolve its binding in one compiler request per
	// file, keeping locations distinct so aliases and shadowed names still work.
	const locations = new WeakMap<ts.Node, CompilerSymbol | undefined>()
	const aliases = new WeakMap<CompilerSymbol, CompilerSymbol>()
	const locationOf = (ref: ts.Node) => (ts.isPropertyAccessExpression(ref) ? ref.name : ref)
	function prefetchCalls(source: ts.SourceFile) {
		const refs: ts.Node[] = []
		walk(source, (node) => {
			if (!ts.isCallExpression(node)) return
			const callee = node.expression
			if (ts.isIdentifier(callee) || ts.isPropertyAccessExpression(callee))
				refs.push(locationOf(callee))
		})
		if (refs.length === 0) return
		const symbols = checker.getSymbolAtLocation(refs)
		refs.forEach((ref, index) => locations.set(ref, symbols[index]))
	}

	function declaration(ref: ts.Node) {
		const location = locationOf(ref)
		const symbol = ts.isShorthandPropertyAssignment(ref)
			? checker.getShorthandAssignmentValueSymbol(ref)
			: locations.has(location)
				? locations.get(location)
				: checker.getSymbolAtLocation(location)
		if (!symbol) return
		if ((symbol.flags & SymbolFlags.Alias) === 0) return symbol.valueDeclaration?.resolve()
		let target = aliases.get(symbol)
		if (!target) {
			target = checker.getAliasedSymbol(symbol)
			aliases.set(symbol, target)
		}
		return target.valueDeclaration?.resolve()
	}

	function importedSpec(node: ts.Expression): { module: string; name?: string } | undefined {
		if (!ts.isIdentifier(node)) return
		const binding = checker.getSymbolAtLocation(node)?.declarations[0]?.resolve()
		if (!binding || !(ts.isNamespaceImport(binding) || ts.isImportSpecifier(binding))) return
		const statement = ancestorOf(binding, ts.isImportDeclaration)
		if (
			!statement ||
			!ts.isImportDeclaration(statement) ||
			!ts.isStringLiteral(statement.moduleSpecifier)
		)
			return
		const module = statement.moduleSpecifier.text
		if (ts.isNamespaceImport(binding)) return { module }
		return { module, name: (binding.propertyName ?? binding.name).text }
	}

	function importedModule(receiver: ts.Expression) {
		const spec = importedSpec(receiver)
		if (!spec) return
		if (!spec.name) return spec.module
		return spec.module === "effect" ? "effect/" + spec.name : undefined
	}

	function isCallbackArgument(call: ts.CallExpression, index: number) {
		const signature = checker.getResolvedSignature(call)
		const source = signature?.declaration?.resolve()?.getSourceFile().fileName
		if (!source) return false
		const path = auditPath(source)
		if (/\/lib\.[^/]+\.d\.ts$/.test(path)) return index === 0
		if (!/\/(?:effect\/dist|effect-orm|packages\/(?:backend(?:-[a-z-]+)?|db)\/src)\//.test(path))
			return false
		const parameter = checker.getContextualTypeForArgumentAtIndex(call, index)
		if (!parameter) return false
		const members = parameter.isUnionType() ? parameter.getTypes() : [parameter]
		return members.some((type) => type.getCallSignatures().length > 0)
	}

	function isOrmSqlTag(tag: ts.Expression) {
		const unwrapped = unwrapExpression(tag)
		if (ts.isPropertyAccessExpression(unwrapped) && unwrapped.name.text === "sql") {
			return importedModule(unwrapped.expression) === "@maple-dev/effect-orm/database"
		}
		if (ts.isIdentifier(unwrapped)) {
			const spec = importedSpec(unwrapped)
			return spec?.module === "@maple-dev/effect-orm/database" && spec.name === "sql"
		}
		return false
	}

	function isPipeFunction(expr: ts.Expression) {
		const spec = importedSpec(expr)
		return Boolean(
			spec && (spec.module === "effect" || spec.module === "effect/Function") && spec.name === "pipe",
		)
	}

	function layerCombinatorName(call: ts.CallExpression): string | undefined {
		if (ts.isPropertyAccessExpression(call.expression)) {
			if (importedModule(call.expression.expression) === "effect/Layer") {
				return call.expression.name.text
			}
		} else if (ts.isIdentifier(call.expression)) {
			const spec = importedSpec(call.expression)
			if (spec?.module === "effect/Layer" && spec.name) return spec.name
		}
		return undefined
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
		serviceAt(service).implementations.push({ ...site(body), lines: lineCount(body) })
	}

	function register(node: ts.ClassDeclaration | ts.VariableDeclaration, call: ts.CallExpression) {
		const callee = ts.isCallExpression(call.expression) ? call.expression.expression : call.expression
		const key = call.arguments[0]
		if (!node.name || !key || !isStaticString(key)) return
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
		const target = unwrapExpression(ref)
		if (ts.isPropertyAccessExpression(target) && target.name.text === "make") {
			reads.push({ node, ref: target.expression, via: "make" })
		} else if (ts.isIdentifier(target) || ts.isPropertyAccessExpression(target)) {
			reads.push({ node, ref: target, via })
		}
	}

	function isTopLevelVariable(node: ts.Node): node is ts.VariableDeclaration {
		return Boolean(
			ts.isVariableDeclaration(node) &&
			ts.isVariableDeclarationList(node.parent) &&
			ts.isVariableStatement(node.parent.parent) &&
			ts.isSourceFile(node.parent.parent.parent),
		)
	}

	function isTopLevelHelperDeclaration(node: ts.Node): boolean {
		if (ts.isFunctionDeclaration(node) && ts.isSourceFile(node.parent)) return Boolean(node.body)
		if (isTopLevelVariable(node)) return Boolean(node.initializer)
		if (
			(ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node)) &&
			ts.isObjectLiteralExpression(node.parent)
		) {
			const outer = ancestorOf(node.parent, (n) => isTopLevelVariable(n))
			if (outer && isTopLevelVariable(outer) && outer.initializer) {
				return unwrapExpression(outer.initializer) === node.parent
			}
		}
		return false
	}

	function isFunctionValuedHelper(decl: ts.Node): boolean {
		if (ts.isFunctionDeclaration(decl) || ts.isMethodDeclaration(decl)) return true
		const init = ts.isVariableDeclaration(decl)
			? decl.initializer
			: ts.isPropertyAssignment(decl)
				? decl.initializer
				: undefined
		if (!init) return false
		const expr = unwrapExpression(init)
		if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return true
		if (ts.isCallExpression(expr)) {
			const inner = ts.isCallExpression(expr.expression) ? expr.expression.expression : expr.expression
			if (
				ts.isPropertyAccessExpression(inner) &&
				importedModule(inner.expression) === "effect/Effect" &&
				(inner.name.text === "fn" || inner.name.text === "fnUntraced")
			) {
				return true
			}
		}
		return false
	}

	function helperName(decl: ts.Node): string {
		if (ts.isFunctionDeclaration(decl)) return decl.name?.getText() ?? "<anonymous>"
		if (ts.isVariableDeclaration(decl)) return decl.name.getText()
		if (ts.isPropertyAssignment(decl) || ts.isMethodDeclaration(decl)) {
			const outer = ancestorOf(decl, isTopLevelVariable)
			const prefix = outer && ts.isVariableDeclaration(outer) ? `${outer.name.getText()}.` : ""
			return `${prefix}${decl.name.getText()}`
		}
		return "<helper>"
	}

	for (const file of rootFiles.toSorted()) {
		const source = program.getSourceFile(file)
		if (!source) throw new Error("Missing source file " + file)
		prefetchCalls(source)
		const normalizedFile = auditPath(file)
		const isTableFile = normalizedFile.includes("/packages/db/src/tables/")
		// Avoid a compiler RPC for every unrelated call. Still verify the actual binding
		// for each candidate, including renamed imports and shadowed identifiers.
		const provideNames = new Set<string>()
		const pipeNames = new Set<string>()
		for (const statement of source.statements) {
			if (!ts.isImportDeclaration(statement)) continue
			const bindings = statement.importClause?.namedBindings
			if (!bindings || !ts.isNamedImports(bindings)) continue
			for (const spec of bindings.elements) {
				const name = (spec.propertyName ?? spec.name).text
				if (name === "provide" || name === "provideMerge") provideNames.add(spec.name.text)
				if (name === "pipe") pipeNames.add(spec.name.text)
			}
		}
		walk(source, (node) => {
			if (isTableFile && isTopLevelVariable(node) && node.initializer) {
				const init = unwrapExpression(node.initializer)
				if (ts.isCallExpression(init) && isStaticString(init.arguments[0])) {
					const callee = init.expression
					const isTableCall =
						(ts.isPropertyAccessExpression(callee) && callee.name.text === "table") ||
						(ts.isIdentifier(callee) && callee.text === "table")
					if (isTableCall) {
						sqlTables.set(init.arguments[0].text.toLowerCase(), node.name.getText())
					}
				}
			}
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
			if (ts.isYieldExpression(node) && node.asteriskToken) {
				read(node, node.expression, "yield*")
				if (node.expression) {
					const yielded = unwrapExpression(node.expression)
					if (ts.isIdentifier(yielded) || ts.isPropertyAccessExpression(yielded)) {
						const target = declaration(yielded)
						if (target && isTopLevelHelperDeclaration(target)) {
							helperCalls.push({ call: node, target, site: site(node) })
						}
					}
				}
			}
			if (ts.isTaggedTemplateExpression(node) && isOrmSqlTag(node.tag)) {
				rawSqlTemplates.push(node)
			}
			if (!ts.isCallExpression(node)) return
			if (ts.isIdentifier(node.expression) && provideNames.has(node.expression.text))
				layerProvisionRoots.push(node)
			if (ts.isPropertyAccessExpression(node.expression)) {
				const { expression: receiver, name } = node.expression
				switch (name.text) {
					case "provide":
					case "provideMerge":
						layerProvisionRoots.push(node)
						break
					case "insertInto":
					case "update":
					case "deleteFrom":
						if (importedModule(receiver) === "@maple-dev/effect-orm/postgres")
							ormMutations.push(node)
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
					case "map":
					case "flatMap":
					case "andThen":
					case "tap":
						if (importedModule(receiver) === "effect/Effect")
							read(node, node.arguments[0], name.text)
						break
					case "get":
					case "getOption":
						if (importedModule(receiver) === "effect/Context")
							read(node, node.arguments.at(-1), name.text)
				}
			}
			// Record potential static helper calls (resolved after all services/layers are registered).
			if (ts.isIdentifier(node.expression) || ts.isPropertyAccessExpression(node.expression)) {
				const target = declaration(node.expression)
				if (target && isTopLevelHelperDeclaration(target)) {
					helperCalls.push({ call: node, target, site: site(node) })
				}
			}
			// Record callback arguments passed to Effect/db/collection invocation combinators.
			const isCallbackCombinator =
				(ts.isPropertyAccessExpression(node.expression) &&
					EFFECT_CALLBACK_METHODS.has(node.expression.name.text)) ||
				(ts.isIdentifier(node.expression) &&
					pipeNames.has(node.expression.text) &&
					isPipeFunction(node.expression))
			if (isCallbackCombinator) {
				for (const [index, arg] of node.arguments.entries()) {
					const unwrapped = unwrapExpression(arg)
					if (!ts.isIdentifier(unwrapped) && !ts.isPropertyAccessExpression(unwrapped)) continue
					const target = declaration(unwrapped)
					if (target && isTopLevelHelperDeclaration(target) && isFunctionValuedHelper(target)) {
						// Use the resolved overload so data, options and Array.map's thisArg
						// are not mistaken for callbacks, including in curried calls.
						if (isCallbackArgument(node, index))
							helperCalls.push({ call: node, target, site: site(unwrapped) })
					}
				}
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

	function isOwnedFactoryDeclaration(decl: ts.Node) {
		if (services.has(decl)) return true
		if (ts.isVariableDeclaration(decl) && decl.initializer && owners.has(decl.initializer)) return true
		if (ts.isFunctionDeclaration(decl) && decl.body && owners.has(decl.body)) return true
		return false
	}

	function enclosingHelper(node: ts.Node): ts.Node | undefined {
		let topVar: ts.VariableDeclaration | undefined
		let propHelper: ts.PropertyAssignment | ts.MethodDeclaration | undefined
		for (let current = node; !ts.isSourceFile(current); current = current.parent) {
			if (ts.isFunctionDeclaration(current) && ts.isSourceFile(current.parent)) {
				return isOwnedFactoryDeclaration(current) ? undefined : current
			}
			if (
				(ts.isPropertyAssignment(current) || ts.isMethodDeclaration(current)) &&
				ts.isObjectLiteralExpression(current.parent)
			) {
				propHelper = current
			}
			if (isTopLevelVariable(current)) {
				topVar = current
				break
			}
		}
		if (!topVar || isOwnedFactoryDeclaration(topVar)) return undefined
		if (propHelper && topVar.initializer && unwrapExpression(topVar.initializer) === propHelper.parent) {
			return propHelper
		}
		return topVar
	}

	// Build reverse call graph for top-level helper write attribution.
	const helperCalledBy = new Map<
		ts.Node,
		{ callerService?: Graph.NodeIndex; callerHelper?: ts.Node; site: Site }[]
	>()
	for (const { call, target, site: callSite } of helperCalls) {
		if (isOwnedFactoryDeclaration(target)) continue
		const callers = ownersOf(call)
		if (callers) {
			const list = helperCalledBy.get(target) ?? []
			for (const owner of callers) list.push({ callerService: owner, site: callSite })
			helperCalledBy.set(target, list)
			continue
		}
		const callerHelper = enclosingHelper(call)
		if (callerHelper && callerHelper !== target) {
			const list = helperCalledBy.get(target) ?? []
			list.push({ callerHelper, site: callSite })
			helperCalledBy.set(target, list)
		}
	}
	for (const list of helperCalledBy.values()) {
		list.sort((a, b) => {
			const byFile = a.site.file.localeCompare(b.site.file)
			return byFile !== 0 ? byFile : Num.subtract(a.site.line, b.site.line)
		})
	}

	const helperOwnersCache = new Map<ts.Node, Map<Graph.NodeIndex, Site[]>>()
	function resolveHelperOwners(helper: ts.Node) {
		const cached = helperOwnersCache.get(helper)
		if (cached) return cached
		const found = new Map<Graph.NodeIndex, Site[]>()
		const visitedDepth = new Map<ts.Node, number>([[helper, 0]])
		const queue: { node: ts.Node; depth: number; chain: Site[] }[] = [
			{ node: helper, depth: 0, chain: [] },
		]
		for (let i = 0; i < queue.length; i = Num.increment(i)) {
			const entry = queue[i]
			if (!entry) continue
			const incoming = helperCalledBy.get(entry.node)
			if (!incoming) continue
			for (const edge of incoming) {
				if (edge.callerService !== undefined) {
					if (!found.has(edge.callerService)) {
						found.set(edge.callerService, [edge.site, ...entry.chain])
					}
					continue
				}
				const nextDepth = Num.increment(entry.depth)
				if (edge.callerHelper !== undefined && nextDepth < MAX_HELPER_DEPTH) {
					const prev = visitedDepth.get(edge.callerHelper)
					if (prev !== undefined && prev <= nextDepth) continue
					visitedDepth.set(edge.callerHelper, nextDepth)
					queue.push({
						node: edge.callerHelper,
						depth: nextDepth,
						chain: [edge.site, ...entry.chain],
					})
				}
			}
		}
		helperOwnersCache.set(helper, found)
		return found
	}

	// Functions and Effect values only. Tables, schemas and HttpApiBuilder.group registrations are declarative.
	function isFactory(decl: ts.Node) {
		if (isFunctionValuedHelper(decl)) return true
		let expr =
			ts.isVariableDeclaration(decl) && decl.initializer
				? unwrapExpression(decl.initializer)
				: undefined
		while (expr && ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression)) {
			const { expression: receiver, name } = expr.expression
			if (name.text !== "pipe") return importedModule(receiver) === "effect/Effect"
			expr = unwrapExpression(receiver)
		}
		return false
	}

	// Lines inside a service's own factory already count toward that service.
	function unownedLines(decl: ts.Node) {
		let owned = 0
		function visit(node: ts.Node) {
			if (owners.has(node)) owned = Num.sum(owned, lineCount(node))
			else node.forEachChild(visit)
		}
		visit(decl)
		return Num.subtract(lineCount(decl), owned)
	}

	const factories: Factory[] = []
	for (const file of rootFiles) {
		if (!FACTORY_SCOPE.test(workspacePath(file))) continue
		for (const statement of program.getSourceFile(file)?.statements ?? []) {
			const declarations = ts.isVariableStatement(statement)
				? statement.declarationList.declarations
				: ts.isFunctionDeclaration(statement)
					? [statement]
					: []
			for (const decl of declarations) {
				if (
					lineCount(decl) < largeFactoryLines ||
					isOwnedFactoryDeclaration(decl) ||
					!isFactory(decl)
				)
					continue
				const lines = unownedLines(decl)
				if (lines < largeFactoryLines) continue
				const start = site(decl)
				const name = helperName(decl)
				const usedBy = [...resolveHelperOwners(decl).keys()]
					.map((index) => serviceAt(index).id)
					.sort()
				factories.push({ ...start, id: `${start.file}#${name}`, name, lines, usedBy })
			}
		}
	}

	const rawMutations: RawMutation[] = []
	for (const call of ormMutations) {
		const table = call.arguments[0]
		if (!table || !ts.isPropertyAccessExpression(call.expression)) continue
		const def = declaration(table)
		if (
			!def ||
			!ts.isVariableDeclaration(def) ||
			!auditPath(def.getSourceFile().fileName).includes("/packages/db/src/tables/")
		)
			continue
		rawMutations.push({
			node: call,
			...site(call),
			offset: call.getStart(),
			table: def.name.getText(),
			operation: call.expression.name.text,
			source: "orm",
		})
	}
	for (const tagged of rawSqlTemplates) {
		const file = workspacePath(tagged.getSourceFile().fileName)
		for (const match of extractRawSqlWrites(tagged.template, sqlTables)) {
			rawMutations.push({
				node: tagged,
				file,
				line: match.line,
				offset: match.offset,
				table: match.table,
				operation: match.operation,
				source: "raw-sql",
			})
		}
	}

	const seenWrites = new Set<string>()
	for (const mutation of rawMutations) {
		const baseWrite: Write = {
			file: mutation.file,
			line: mutation.line,
			offset: mutation.offset,
			table: mutation.table,
			operation: mutation.operation,
			source: mutation.source,
		}
		const callers = ownersOf(mutation.node)
		if (callers) {
			for (const owner of callers) {
				const ownerId = serviceAt(owner).id
				const key = `${mutation.file}:${mutation.offset}#${mutation.operation}#${mutation.table}#${ownerId}`
				if (seenWrites.has(key)) continue
				seenWrites.add(key)
				writes.push({ ...baseWrite, owner: ownerId })
			}
			continue
		}
		const helper = enclosingHelper(mutation.node)
		if (helper) {
			const attributed = resolveHelperOwners(helper)
			if (attributed.size > 0) {
				const name = helperName(helper)
				const sortedOwners = [...attributed.entries()].sort((a, b) =>
					serviceAt(a[0]).id.localeCompare(serviceAt(b[0]).id),
				)
				for (const [owner, callChain] of sortedOwners) {
					const ownerId = serviceAt(owner).id
					const key = `${mutation.file}:${mutation.offset}#${mutation.operation}#${mutation.table}#${ownerId}`
					if (seenWrites.has(key)) continue
					seenWrites.add(key)
					writes.push({ ...baseWrite, owner: ownerId, helper: name, callChain })
				}
				continue
			}
		}
		const key = `${mutation.file}:${mutation.offset}#${mutation.operation}#${mutation.table}#`
		if (seenWrites.has(key)) continue
		seenWrites.add(key)
		writes.push(baseWrite)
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

	// Build unique key lookup for Context.Service variable declarations whose Layer type encodes the key literal.
	const keyCounts = new Map<string, Graph.NodeIndex | null>()
	for (const [index, service] of graph) {
		keyCounts.set(service.key, keyCounts.has(service.key) ? null : index)
	}
	const uniqueServiceByKey = new Map<string, Graph.NodeIndex>()
	for (const [key, index] of keyCounts) {
		if (index !== null) uniqueServiceByKey.set(key, index)
	}

	function resolveServiceFromType(type: Type | undefined): Graph.NodeIndex | undefined {
		if (!type || type.isIntrinsicType() || type.isErrorType()) return undefined
		const symDecl = type.getSymbol()?.valueDeclaration?.resolve()
		if (symDecl) {
			const found = services.get(symDecl)
			if (found !== undefined) return found
		}
		const aliasDecl = type.getAliasSymbol()?.valueDeclaration?.resolve()
		if (aliasDecl) {
			const found = services.get(aliasDecl)
			if (found !== undefined) return found
		}
		if (type.isStringLiteralType()) {
			return uniqueServiceByKey.get(type.value)
		}
		const keyProp = type.getProperty("key")
		if (keyProp) {
			const keyType = checker.getTypeOfSymbol(keyProp)
			if (keyType.isStringLiteralType()) return uniqueServiceByKey.get(keyType.value)
		}
		if (type.isTypeReference()) {
			const first = checker.getTypeArguments(type)[0]
			if (first?.isStringLiteralType()) return uniqueServiceByKey.get(first.value)
		}
		return undefined
	}

	function servicesInType(type: Type | undefined): Set<Graph.NodeIndex> {
		const result = new Set<Graph.NodeIndex>()
		if (!type) return result
		const parts = type.isUnionType() ? type.getTypes() : [type]
		for (const part of parts) {
			const idx = resolveServiceFromType(part)
			if (idx !== undefined) result.add(idx)
		}
		return result
	}

	function layerTypeServices(expr: ts.Expression): {
		rout: Set<Graph.NodeIndex>
		rin: Set<Graph.NodeIndex>
	} {
		const type = checker.getTypeAtLocation(expr)
		const sym = type.getSymbol()
		const declFile = sym?.declarations?.[0]?.resolve()?.getSourceFile().fileName
		if (
			!type.isTypeReference() ||
			sym?.name !== "Layer" ||
			!declFile ||
			!/\/effect\/dist\/Layer\.d\.ts$/i.test(auditPath(declFile))
		) {
			return { rout: new Set(), rin: new Set() }
		}
		const typeArgs = checker.getTypeArguments(type)
		return {
			rout: servicesInType(typeArgs[0]),
			rin: servicesInType(typeArgs[2]),
		}
	}

	function resolveSingleReturnExpr(
		fn: ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction,
	): ts.Expression | undefined {
		if (!fn.body) return undefined
		if (!ts.isBlock(fn.body)) return fn.body
		let found: ts.Expression | undefined
		let multiple = false
		function search(n: ts.Node) {
			if (multiple) return
			if (
				n !== fn.body &&
				(ts.isFunctionDeclaration(n) ||
					ts.isFunctionExpression(n) ||
					ts.isArrowFunction(n) ||
					ts.isMethodDeclaration(n))
			)
				return
			if (ts.isReturnStatement(n)) {
				if (found || !n.expression) multiple = true
				else found = n.expression
				return
			}
			n.forEachChild(search)
		}
		search(fn.body)
		return multiple ? undefined : found
	}

	// Cache only complete traversals at the same remaining depth.
	const layerCache = new Map<ts.Node, Map<number, LayerDecomposition>>()
	let truncations = 0
	const seenProvisions = new Set<string>()

	function recordProvisionEdges(
		selfInfo: LayerDecomposition,
		thatInfo: LayerDecomposition,
		via: Provision["via"],
		callSite: Site,
	) {
		for (const comp of selfInfo.components) {
			for (const req of comp.remainingReq) {
				if (comp.owner === req || !thatInfo.provided.has(req)) continue
				const source = serviceAt(comp.owner).id
				const target = serviceAt(req).id
				const key = `${source}#${target}#${via}#${callSite.file}:${callSite.line}`
				if (seenProvisions.has(key)) continue
				seenProvisions.add(key)
				provisions.push({ ...callSite, source, target, via })
			}
		}
	}

	function applyProvision(
		selfInfo: LayerDecomposition,
		thatInfo: LayerDecomposition,
		mergeProvided: boolean,
	): LayerDecomposition {
		const provided = new Set(selfInfo.provided)
		if (mergeProvided) {
			for (const p of thatInfo.provided) provided.add(p)
		}
		const components: LayerComponent[] = selfInfo.components.map((c) => {
			const remainingReq = new Set<Graph.NodeIndex>()
			for (const req of c.remainingReq) {
				if (!thatInfo.provided.has(req)) remainingReq.add(req)
			}
			return { owner: c.owner, remainingReq }
		})
		for (const c of thatInfo.components) {
			components.push({ owner: c.owner, remainingReq: new Set(c.remainingReq) })
		}
		return { provided, components }
	}

	// A returned parameter can still refer to a replacement layer. Follow straight-line
	// assignments only. A conditional or nested write makes the resulting layer uncertain.
	function returnedInput(
		body: ts.Node,
		input: ts.ParameterDeclaration,
		value: ts.Identifier,
	): ts.Expression | undefined {
		let result: ts.Expression | undefined = value
		walk(body, (node) => {
			if (!result || !ts.isBinaryExpression(node) || !ts.isAssignmentOperator(node.operatorToken.kind))
				return
			const target = unwrapExpression(node.left)
			if (!ts.isIdentifier(target) || declaration(target) !== input) return
			// Self-assignment keeps the current layer, including any earlier replacement.
			const rhs = unwrapExpression(node.right)
			const plainAssignment = node.operatorToken.kind === ts.SyntaxKind.EqualsToken
			if (plainAssignment && ts.isIdentifier(rhs) && declaration(rhs) === input) return
			result =
				plainAssignment &&
				ts.isExpressionStatement(node.parent) &&
				node.parent.parent === body &&
				node.end <= value.getStart()
					? rhs
					: undefined
		})
		return result
	}

	function applyPipeStage(
		acc: LayerDecomposition,
		stageExpr: ts.Expression,
		depth: number,
		visiting: Set<ts.Node>,
		recordAt?: boolean,
	): LayerDecomposition {
		const stage = unwrapExpression(stageExpr)
		const nextDepth = Num.increment(depth)
		if (ts.isCallExpression(stage)) {
			const comb = layerCombinatorName(stage)
			if ((comb === "provide" || comb === "provideMerge") && stage.arguments.length === 1) {
				const thatArg = stage.arguments[0]
				if (thatArg) {
					const thatInfo = decomposeLayer(thatArg, nextDepth, visiting)
					const via: Provision["via"] =
						comb === "provideMerge" ? "Layer.provideMerge" : "Layer.provide"
					if (recordAt) recordProvisionEdges(acc, thatInfo, via, site(stage))
					return applyProvision(acc, thatInfo, comb === "provideMerge")
				}
			}
			if (comb === "merge" && stage.arguments.length === 1 && stage.arguments[0]) {
				const otherInfo = decomposeLayer(stage.arguments[0], nextDepth, visiting)
				return mergeDecompositions([acc, otherInfo])
			}
			if (
				comb &&
				[
					"fresh",
					"memoize",
					"orDie",
					"catch",
					"catchAll",
					"catchCause",
					"tap",
					"tapError",
					"annotateLogs",
					"withSpan",
				].includes(comb)
			) {
				return acc
			}
		} else if (
			ts.isPropertyAccessExpression(stage) &&
			importedModule(stage.expression) === "effect/Layer"
		) {
			if (["fresh", "orDie", "memoize"].includes(stage.name.text)) return acc
		}
		if (ts.isArrowFunction(stage) || ts.isFunctionExpression(stage)) {
			const returned = resolveSingleReturnExpr(stage)
			if (returned) {
				const value = unwrapExpression(returned)
				const input = stage.parameters[0]
				if (input && ts.isIdentifier(value) && declaration(value) === input) {
					const resolved = returnedInput(stage.body, input, value)
					if (resolved === value) return acc
					if (!resolved) return { provided: new Set(), components: [] }
					return decomposeLayer(resolved, nextDepth, visiting)
				}
				return decomposeLayer(value, nextDepth, visiting)
			}
		}
		return { provided: new Set(), components: [] }
	}

	function decomposeLayer(
		expr: ts.Expression,
		depth = 0,
		visiting = new Set<ts.Node>(),
	): LayerDecomposition {
		const node = unwrapExpression(expr)
		if (depth > MAX_LAYER_DEPTH || visiting.has(node)) {
			truncations = Num.increment(truncations)
			const { rout } = layerTypeServices(node)
			return { provided: rout, components: [] }
		}

		const cached = layerCache.get(node)?.get(depth)
		if (cached) return cloneDecomposition(cached)
		const before = truncations
		visiting.add(node)
		const nextDepth = Num.increment(depth)
		let result: LayerDecomposition
		try {
			if (ts.isArrayLiteralExpression(node)) {
				const items: LayerDecomposition[] = []
				for (const el of node.elements) {
					if (ts.isSpreadElement(el)) items.push(decomposeLayer(el.expression, nextDepth, visiting))
					else if (!ts.isOmittedExpression(el)) items.push(decomposeLayer(el, nextDepth, visiting))
				}
				result = mergeDecompositions(items)
			} else if (ts.isCallExpression(node)) {
				const comb = layerCombinatorName(node)
				if (
					ts.isPropertyAccessExpression(node.expression) &&
					node.expression.name.text === "pipe" &&
					node.arguments.length > 0
				) {
					let acc = decomposeLayer(node.expression.expression, nextDepth, visiting)
					for (const stage of node.arguments) {
						acc = applyPipeStage(acc, stage, nextDepth, visiting, false)
					}
					result = acc
				} else if (isPipeFunction(node.expression) && node.arguments.length > 0) {
					const [first, ...stages] = node.arguments
					let acc: LayerDecomposition = first
						? decomposeLayer(first, nextDepth, visiting)
						: { provided: new Set<Graph.NodeIndex>(), components: [] }
					for (const stage of stages) {
						acc = applyPipeStage(acc, stage, nextDepth, visiting, false)
					}
					result = acc
				} else if (comb === "mergeAll" || (comb === "merge" && node.arguments.length === 2)) {
					result = mergeDecompositions(
						node.arguments.map((arg) => decomposeLayer(arg, nextDepth, visiting)),
					)
				} else if (
					(comb === "provide" || comb === "provideMerge") &&
					node.arguments.length === 2 &&
					node.arguments[0] &&
					node.arguments[1]
				) {
					const selfInfo = decomposeLayer(node.arguments[0], nextDepth, visiting)
					const thatInfo = decomposeLayer(node.arguments[1], nextDepth, visiting)
					result = applyProvision(selfInfo, thatInfo, comb === "provideMerge")
				} else if (
					ts.isCallExpression(node.expression) &&
					node.arguments.length === 1 &&
					node.arguments[0]
				) {
					const innerComb = layerCombinatorName(node.expression)
					if (
						(innerComb === "provide" || innerComb === "provideMerge") &&
						node.expression.arguments.length === 1 &&
						node.expression.arguments[0]
					) {
						const selfInfo = decomposeLayer(node.arguments[0], nextDepth, visiting)
						const thatInfo = decomposeLayer(node.expression.arguments[0], nextDepth, visiting)
						result = applyProvision(selfInfo, thatInfo, innerComb === "provideMerge")
					} else if (
						innerComb === "merge" &&
						node.expression.arguments.length === 1 &&
						node.expression.arguments[0]
					) {
						result = mergeDecompositions([
							decomposeLayer(node.arguments[0], nextDepth, visiting),
							decomposeLayer(node.expression.arguments[0], nextDepth, visiting),
						])
					} else {
						result = fallbackLayerType(node)
					}
				} else if (comb === "effect" || comb === "succeed" || comb === "sync" || comb === "scoped") {
					const { rout, rin } = layerTypeServices(node)
					if (rout.size === 0 && node.arguments[0]) {
						const tag = node.arguments[0]
						const def =
							tag.kind === ts.SyntaxKind.ThisKeyword
								? ancestorOf(node, ts.isClassDeclaration)
								: declaration(tag)
						const owner = def && services.get(def)
						if (owner !== undefined) rout.add(owner)
					}
					if (rout.size === 1) {
						const owner = [...rout][0]!
						rin.delete(owner)
						result = { provided: rout, components: [{ owner, remainingReq: rin }] }
					} else {
						result = { provided: rout, components: [] }
					}
				} else if (
					comb &&
					[
						"fresh",
						"memoize",
						"orDie",
						"tap",
						"tapError",
						"catch",
						"catchAll",
						"catchCause",
					].includes(comb) &&
					node.arguments[0]
				) {
					result = decomposeLayer(node.arguments[0], nextDepth, visiting)
				} else if (
					ts.isIdentifier(node.expression) ||
					ts.isPropertyAccessExpression(node.expression)
				) {
					const def = declaration(node.expression)
					let returned: ts.Expression | undefined
					if (def && ts.isFunctionDeclaration(def)) returned = resolveSingleReturnExpr(def)
					else if (def && ts.isVariableDeclaration(def) && def.initializer) {
						const init = unwrapExpression(def.initializer)
						if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
							returned = resolveSingleReturnExpr(init)
						}
					}
					result = returned
						? decomposeLayer(returned, nextDepth, visiting)
						: fallbackLayerType(node)
				} else {
					result = fallbackLayerType(node)
				}
			} else if (
				ts.isPropertyAccessExpression(node) &&
				importedModule(node.expression) === "effect/Layer" &&
				node.name.text === "empty"
			) {
				result = { provided: new Set(), components: [] }
			} else if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
				const def = declaration(node)
				const init =
					def && (ts.isVariableDeclaration(def) || ts.isPropertyDeclaration(def))
						? def.initializer
						: undefined
				if (init) {
					result = decomposeLayer(init, nextDepth, visiting)
				} else {
					result = fallbackLayerType(node)
				}
			} else if (ts.isConditionalExpression(node)) {
				// Avoid guessing across branches; keep TS ROut union for provider-side matching.
				const { rout } = layerTypeServices(node)
				result = { provided: rout, components: [] }
			} else {
				result = fallbackLayerType(node)
			}
		} finally {
			visiting.delete(node)
		}
		if (before === truncations) {
			const levels = layerCache.get(node) ?? new Map<number, LayerDecomposition>()
			levels.set(depth, cloneDecomposition(result))
			layerCache.set(node, levels)
		}
		return result
	}

	function fallbackLayerType(node: ts.Expression): LayerDecomposition {
		const { rout, rin } = layerTypeServices(node)
		if (rout.size === 1) {
			const owner = [...rout][0]!
			rin.delete(owner)
			return { provided: rout, components: [{ owner, remainingReq: rin }] }
		}
		// Never guess which service inside an opaque multi-service layer owns a requirement.
		return { provided: rout, components: [] }
	}

	// Evaluate every Layer.provide / Layer.provideMerge call site in its composition context.
	const processedPipes = new Set<ts.CallExpression>()
	for (const call of layerProvisionRoots) {
		const comb = layerCombinatorName(call)
		if (comb !== "provide" && comb !== "provideMerge") continue
		const via: Provision["via"] = comb === "provideMerge" ? "Layer.provideMerge" : "Layer.provide"

		// Data-first: Layer.provide(self, that)
		if (call.arguments.length === 2 && call.arguments[0] && call.arguments[1]) {
			const selfInfo = decomposeLayer(call.arguments[0])
			const thatInfo = decomposeLayer(call.arguments[1])
			recordProvisionEdges(selfInfo, thatInfo, via, site(call))
			continue
		}

		if (call.arguments.length !== 1 || !call.arguments[0]) continue

		// Curried: Layer.provide(that)(self)
		if (ts.isCallExpression(call.parent) && call.parent.expression === call && call.parent.arguments[0]) {
			const selfInfo = decomposeLayer(call.parent.arguments[0])
			const thatInfo = decomposeLayer(call.arguments[0])
			recordProvisionEdges(selfInfo, thatInfo, via, site(call))
			continue
		}

		// Pipe stage: self.pipe(..., Layer.provide(that), ...) or pipe(self, ..., Layer.provide(that), ...)
		if (ts.isCallExpression(call.parent) && !processedPipes.has(call.parent)) {
			const pipeCall = call.parent
			const isMethodPipe =
				ts.isPropertyAccessExpression(pipeCall.expression) && pipeCall.expression.name.text === "pipe"
			const isFnPipe = isPipeFunction(pipeCall.expression)
			if (isMethodPipe || isFnPipe) {
				processedPipes.add(pipeCall)
				const base = isMethodPipe ? pipeCall.expression.expression : pipeCall.arguments[0]
				const stages = isMethodPipe ? pipeCall.arguments : pipeCall.arguments.slice(1)
				if (base) {
					let acc = decomposeLayer(base)
					for (const stage of stages) {
						acc = applyPipeStage(acc, stage, 0, new Set(), true)
					}
				}
			}
		}
	}

	return {
		files: rootFiles.length,
		graph: Graph.endMutation(graph),
		consumers,
		writes,
		provisions,
		factories,
	}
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
					...scan(project, LARGE_FACTORY_LINES),
					sourceFiles: project.parsedCommandLine.fileNames.map(workspacePath),
				}
			}),
		(api) => compilerCall("close", () => api.close()),
	)
