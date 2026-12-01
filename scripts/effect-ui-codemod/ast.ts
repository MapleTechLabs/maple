// The parser and the small AST helpers the codemod reads with. oxc-parser is not a root
// dependency, so it loads through knip, which depends on it (see README).
import { realpathSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"

export type Node = Readonly<{ type: string; start: number; end: number; [key: string]: unknown }>

type ParseResult = Readonly<{
	program: unknown
	errors: ReadonlyArray<Readonly<{ message: string }>>
}>
type ParseSync = (filename: string, source: string, options: Readonly<{ lang: "ts" }>) => ParseResult

const repoRoot = join(import.meta.dirname, "..", "..")

const isParseModule = (value: unknown): value is Readonly<{ parseSync: ParseSync }> =>
	typeof value === "object" &&
	value !== null &&
	"parseSync" in value &&
	typeof value.parseSync === "function"

const loadParser = async (): Promise<ParseSync> => {
	const knip = realpathSync(join(repoRoot, "node_modules", "knip", "package.json"))
	const entry = createRequire(knip).resolve("oxc-parser")
	const module: unknown = await import(entry)
	if (!isParseModule(module)) return Promise.reject(new TypeError("oxc-parser has no parseSync"))
	return module.parseSync
}

const parser = await loadParser()

export const isNode = (value: unknown): value is Node =>
	typeof value === "object" &&
	value !== null &&
	"type" in value &&
	typeof value.type === "string" &&
	"start" in value &&
	typeof value.start === "number" &&
	"end" in value &&
	typeof value.end === "number"

export type Parsed = Readonly<{ program: Node; errors: ReadonlyArray<string> }>

export const parse = (filename: string, source: string): Parsed => {
	const result = parser(filename, source, { lang: "ts" })
	const program = result.program
	if (!isNode(program))
		return { program: { type: "Program", start: 0, end: source.length }, errors: ["no program"] }
	return { program, errors: result.errors.map((error) => error.message) }
}

export const field = (node: Node, key: string): Node | undefined => {
	const value = node[key]
	return isNode(value) ? value : undefined
}

export const list = (node: Node, key: string): ReadonlyArray<Node> => {
	const value = node[key]
	return Array.isArray(value) ? value.filter(isNode) : []
}

export const text = (node: Node, key: string): string | undefined => {
	const value = node[key]
	return typeof value === "string" ? value : undefined
}

// Child nodes in source order; spans that repeat (a shorthand property's key and value) come once.
export const childNodes = (node: Node): ReadonlyArray<Node> => {
	const out: Array<Node> = []
	for (const [key, value] of Object.entries(node)) {
		if (key === "parent") continue
		if (isNode(value)) out.push(value)
		else if (Array.isArray(value)) for (const item of value) if (isNode(item)) out.push(item)
	}
	return out.sort((a, b) => (a.start === b.start ? b.end - a.end : a.start - b.start))
}

export const nameOf = (node: Node | undefined): string | undefined =>
	node !== undefined && node.type === "Identifier" ? text(node, "name") : undefined

export const stringValue = (node: Node | undefined): string | undefined =>
	node !== undefined && node.type === "Literal" && typeof node["value"] === "string"
		? node["value"]
		: undefined

/** `a.b` with a plain identifier on both sides: [a, b]. */
export const memberPath = (node: Node | undefined): readonly [string, string] | undefined => {
	if (node === undefined || node.type !== "MemberExpression" || node["computed"] === true) return undefined
	const object = nameOf(field(node, "object"))
	const property = nameOf(field(node, "property"))
	return object === undefined || property === undefined ? undefined : [object, property]
}

/** A table entry by a name that may not be one of its keys. */
export const lookup = <V>(table: Readonly<Record<string, V>>, key: string): V | undefined =>
	Object.hasOwn(table, key) ? table[key] : undefined
