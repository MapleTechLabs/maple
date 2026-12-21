/**
 * Holds `POLLERS_GRANTS` to the code: every table this Worker's modules read or write must be
 * granted. It parses the modules reachable from the Worker's entries, so it covers a service's
 * methods the pollers never call too, and refuses table uses it cannot classify.
 */
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { POLLERS_GRANTS, type TablePrivilege } from "@maple/db/roles"
import * as Tables from "@maple/db/tables"
import { Array as Arr, Number as Num, Option, Order, Record as Rec, String as Str } from "effect"
import { type CallExpression, type Expression, parseSync, Visitor } from "oxc-parser"
import { expect, it } from "vitest"

const ROOT = fileURLToPath(new URL("../../..", import.meta.url))
const ENTRIES = ["apps/pollers/src/worker.ts", "apps/pollers/src/scheduled.ts"]

/** Files whose table uses are not builder calls, with what they run on each table they name. */
const HAND_CHECKED = new Map<string, ReadonlyArray<TablePrivilege>>([
	// `RESEAL_TARGETS`: raw `select` and `update` on every table it lists.
	["apps/pollers/src/services/secrets/reseal-targets.ts", ["SELECT", "UPDATE"]],
	// Lists the tables an org deletion purges; the purge itself runs in api.
	["packages/backend-core/src/services/org/OrganizationService.ts", []],
])

const BUILDER_PRIVILEGE = new Map<string, TablePrivilege>([
	["from", "SELECT"],
	["innerJoin", "SELECT"],
	["leftJoin", "SELECT"],
	["insertInto", "INSERT"],
	["update", "UPDATE"],
	["deleteFrom", "DELETE"],
])
/** Postgres asks for UPDATE to lock a row, and to take an upsert's update branch. */
const NEEDS_UPDATE = ["forUpdate", "forNoKeyUpdate", "forShare", "forKeyShare", "onConflictDoUpdate"]

const isTable = (value: unknown) => Arr.some(Tables.allTables, (table) => table === value)
const tableNames = Rec.map(
	Rec.filter(Tables, isTable),
	(table) => Option.getOrThrow(Arr.findFirst(Tables.allTables, (candidate) => candidate === table)).name,
)

const resolveModule = (from: string, specifier: string): Option.Option<string> => {
	if (Str.startsWith("@maple/")(specifier)) return Option.some(createRequire(from).resolve(specifier))
	if (!Str.startsWith(".")(specifier)) return Option.none()
	const base = resolve(dirname(from), specifier)
	return Arr.findFirst([base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`], (path) =>
		/\.\w+$/.test(path) ? existsSync(path) : false,
	)
}

const calleeName = (call: CallExpression) =>
	call.callee.type === "MemberExpression" && call.callee.property.type === "Identifier"
		? call.callee.property.name
		: undefined

/** A builder chain's calls, outermost first: `PG.from(A).where(…).forUpdate()` gives three. */
const chain = (node: Expression): ReadonlyArray<CallExpression> =>
	node.type === "CallExpression"
		? [node, ...(node.callee.type === "MemberExpression" ? chain(node.callee.object) : [])]
		: []

interface Access {
	readonly table: string
	readonly privilege: TablePrivilege
}

const scanFile = (path: string) => {
	const file = relative(ROOT, path)
	const source = readFileSync(path, "utf8")
	const { program, module, errors } = parseSync(path, source)
	const text = (start: number, end: number) => Str.slice(start, end)(source)
	const at = (offset: number) => `${file}:${Str.split("\n")(text(0, offset)).length}`
	const unclassified = Arr.map(errors, (error) => `${file}: ${error.message}`)
	const accesses: Array<Access> = []

	const valueImports = Arr.filter(
		module.staticImports,
		({ entries }) => entries.length === 0 || Arr.some(entries, (entry) => !entry.isType),
	)
	const reexports = Arr.flatMap(module.staticExports, ({ entries }) =>
		Arr.flatMap(entries, (entry) =>
			entry.moduleRequest !== null && !entry.isType ? [entry.moduleRequest.value] : [],
		),
	)
	const dynamic = Arr.map(module.dynamicImports, ({ moduleRequest }) =>
		Str.replace(/["'`]/g, "")(text(moduleRequest.start, moduleRequest.end)),
	)
	const imports = Arr.dedupe([
		...Arr.map(valueImports, ({ moduleRequest }) => moduleRequest.value),
		...reexports,
		...dynamic,
	])
	if (Arr.contains(reexports, "@maple/db/tables")) unclassified.push(`${file}: re-exports tables`)

	const tables = new Map<string, string>()
	Arr.forEach(valueImports, ({ moduleRequest, entries, start }) => {
		if (moduleRequest.value !== "@maple/db/tables") return
		Arr.forEach(entries, ({ importName, localName, isType }) => {
			if (isType) return
			if (importName.name === null || importName.name === undefined) {
				if (HAND_CHECKED.get(file) === undefined)
					unclassified.push(`${at(start)} imports every table`)
				return
			}
			const name = Rec.get(tableNames, importName.name)
			if (Option.isSome(name)) tables.set(localName.value, name.value)
		})
	})

	const importsEnd = Arr.reduce(module.staticImports, 0, (latest, { end }) => Num.max(latest, end))
	const references = new Map<number, string>()
	const classified = new Set<number>()
	const typeQueries: Array<{ readonly start: number; readonly end: number }> = []
	const chainTables = (calls: ReadonlyArray<CallExpression>) =>
		Arr.flatMap(calls, (call) => {
			const target = call.arguments[0]
			const known = target?.type === "Identifier" ? tables.get(target.name) : undefined
			return known !== undefined && BUILDER_PRIVILEGE.has(calleeName(call) ?? "") ? [known] : []
		})
	new Visitor({
		Identifier: (node) => {
			const table = tables.get(node.name)
			if (table !== undefined && node.start >= importsEnd) references.set(node.start, table)
		},
		// `typeof X` in a type runs nothing.
		TSTypeQuery: ({ start, end }) => {
			typeQueries.push({ start, end })
		},
		MemberExpression: (node) => {
			// `X.columns.y` types a value; the statement around it names X itself.
			if (node.object.type === "Identifier" && node.property.type === "Identifier") {
				if (node.property.name === "columns") classified.add(node.object.start)
			}
			if (!node.computed) classified.add(node.property.start)
		},
		Property: (node) => {
			if (!node.computed && !node.shorthand) classified.add(node.key.start)
		},
		CallExpression: (node) => {
			const name = calleeName(node) ?? ""
			const target = node.arguments[0]
			const privilege = BUILDER_PRIVILEGE.get(name)
			const onBuilder =
				node.callee.type === "MemberExpression" &&
				node.callee.object.type === "Identifier" &&
				node.callee.object.name === "PG"
			if (privilege !== undefined && target?.type === "Identifier") {
				const table = tables.get(target.name)
				if (table !== undefined) {
					accesses.push({ table, privilege: "SELECT" }, { table, privilege })
					classified.add(target.start)
				} else if (onBuilder) unclassified.push(`${at(node.start)} ${name}(${target.name})`)
			} else if (onBuilder && privilege !== undefined) unclassified.push(`${at(node.start)} ${name}(…)`)
			if (Arr.contains(NEEDS_UPDATE, name)) {
				const locked = chainTables(chain(node))
				if (Arr.isReadonlyArrayEmpty(locked))
					unclassified.push(`${at(node.start)} ${name}() on no known table`)
				accesses.push(...Arr.map(locked, (table): Access => ({ table, privilege: "UPDATE" })))
			}
		},
		TaggedTemplateExpression: (node) => {
			const tag = text(node.tag.start, node.tag.end)
			const statement = text(node.quasi.start, node.quasi.end)
			// Advisory locks and column expressions name no table; anything else is checked by hand.
			if (/^(Orm|PG)\s*\.sql/.test(tag) && /\b(from|join|into|update|delete|call)\b/i.test(statement))
				if (HAND_CHECKED.get(file) === undefined) unclassified.push(`${at(node.start)} raw SQL`)
		},
	}).visit(program)

	Arr.forEach(Arr.fromIterable(references), ([offset, table]) => {
		if (classified.has(offset)) return
		if (Arr.some(typeQueries, ({ start, end }) => start <= offset && offset < end)) return
		const privileges = HAND_CHECKED.get(file)
		if (privileges === undefined) unclassified.push(`${at(offset)} uses ${table} outside a builder call`)
		else accesses.push(...Arr.map(privileges, (privilege): Access => ({ table, privilege })))
	})
	return { imports, accesses, unclassified }
}

const scanWorker = () => {
	const visited = new Set<string>()
	const visit = (path: string): ReadonlyArray<ReturnType<typeof scanFile>> => {
		// `@maple/db` declares the tables; it runs no statement of its own at runtime.
		if (visited.has(path) || Str.startsWith("packages/db/")(relative(ROOT, path))) return []
		visited.add(path)
		if (!/\.tsx?$/.test(path)) return []
		const scanned = scanFile(path)
		const next = Arr.getSomes(Arr.map(scanned.imports, (specifier) => resolveModule(path, specifier)))
		return [scanned, ...Arr.flatMap(next, visit)]
	}
	const files = Arr.flatMap(ENTRIES, (entry) => visit(resolve(ROOT, entry)))
	return {
		files: visited.size,
		unclassified: Arr.flatMap(files, (file) => file.unclassified),
		accesses: Arr.sort(
			Arr.dedupe(
				Arr.flatMap(files, (file) =>
					Arr.map(file.accesses, ({ table, privilege }) => `${table} ${privilege}`),
				),
			),
			Order.String,
		),
	}
}

it("grants every table the pollers' code reads or writes", () => {
	const used = scanWorker()
	// The scan followed the graph; a broken resolver would find little and pass.
	expect(used.files).toBeGreaterThan(500)
	expect(used.unclassified).toEqual([])
	const granted = Arr.flatMap(POLLERS_GRANTS, ({ table, privileges }) =>
		Arr.map(privileges, (privilege) => `${table.name} ${privilege}`),
	)
	// Missing here: add it to `POLLERS_GRANTS` and grant it in a new migration (docs/infra.md).
	expect(Arr.difference(used.accesses, granted)).toEqual([])
})
