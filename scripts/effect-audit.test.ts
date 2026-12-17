import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, posix, resolve, win32 } from "node:path"
import { Effect, Graph } from "effect"
import { graphReport, type jsonReport, review, tree } from "./effect-audit"
import { type Access, auditPath, type Service } from "./lib/effect-audit-scan"

test("Windows source paths match Git without changing literal POSIX backslashes", () => {
	const git = "apps/api/src/routes/orders.ts"
	const native = win32.relative("D:/maple", "D:/maple/" + git)
	expect(auditPath(native, win32.sep)).toBe(git)
	expect(auditPath(git, win32.sep)).toBe(git)
	expect(auditPath("src/a\\b.ts", posix.sep)).toBe("src/a\\b.ts")
})

test("audit the implementation graph, with separate identities for aliases and same-named services", () => {
	const root = resolve(import.meta.dir, "..")
	// Below the workspace so fixture imports resolve against Maple's installed Effect.
	const cwd = mkdtempSync(join(root, ".effect-audit-"))
	function write(path: string, text: string) {
		const file = join(cwd, path)
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, text)
	}
	try {
		const config = "tsconfig.effect-audit.json"
		copyFileSync(join(root, config), join(cwd, config))
		write("packages/db/src/tables/orders.ts", "export const Orders = {}")
		write(
			"packages/core/src/storage.ts",
			`
			import { Context as C, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { Orders } from "../../db/src/tables/orders"
			import { BillingService } from "./billing"
			export const Database = C.Service<{}>("Database")
			export class OrderRepository extends C.Service<OrderRepository>()("repo", {
				make: Effect.gen(function* () {
					yield* Database
					yield* BillingService
					PG.update(Orders)
					return {}
				})
			}) {}
		`,
		)
		write("packages/core/src/index.ts", 'export { OrderRepository as Orders } from "./storage"')
		write(
			"packages/core/src/billing.ts",
			`
			import { Context, Effect, Layer as L } from "effect"
			import { Orders as Repo } from "./index"
			import * as Sql from "@maple-dev/effect-orm/postgres"
			import { Orders as Table } from "../../db/src/tables/orders"
			const make = Effect.gen(function* () {
				yield* Repo
				yield* Effect.serviceOption(Repo)
				Sql.insertInto(Table)
				Sql.update(Table)
				return {}
			})
			export class BillingService extends Context.Service<BillingService>()("bill", { make }) {}
			export class Reader extends Context.Service<Reader, {}>()("read") {}
			export const live = L.effect(Reader, Effect.gen(function* () {
				yield* BillingService
				return {}
			}))
			export class Unrelated extends Context.Service<Unrelated, {}>()("other") {}
		`,
		)
		write(
			"apps/api/src/routes/orders.ts",
			`
			import * as Storage from "../../../../packages/core/src/storage"
			import { Orders as Repo } from "../../../../packages/core/src"
			import { Effect } from "effect"
			const handler = Effect.gen(function* () {
				yield* Storage.Database
				yield* Repo.use(() => Effect.void)
				yield* Effect.serviceOption(Repo)
			})
			function* shadow(Repo: any) { yield* Repo }
			new Map().get(Repo)
			const text = "yield* Repo"
			// yield* Repo
		`,
		)
		write(
			"apps/api/src/other.ts",
			`
			import { Context } from "effect"
			export class Reader extends Context.Service<Reader, {}>()("</script><script>$&</script>") {}
		`,
		)
		write(
			"apps/api/src/routes/orders.test.ts",
			'import { Orders } from "../../../../packages/core/src"; Orders.useSync(x => x)',
		)
		write(
			"packages/core/src/static.ts",
			`
			import { Context, Effect, Layer } from "effect"
			import * as Billing from "./billing"
			export class LocalControl extends Context.Service<LocalControl, {}>()("control") {
				static readonly make = Effect.gen(function* () {
					yield* Billing.Unrelated
					return {}
				})
				static readonly layer = Layer.effect(this, this.make)
			}
			export const open = LocalControl.make.pipe(Effect.scoped)
			export const read = Billing.Unrelated.pipe(Effect.asVoid)
			`,
		)
		const run = (...args: string[]) =>
			execFileSync(
				"node",
				[
					"--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
					join(root, "scripts/effect-audit.ts"),
					...args,
				],
				{ cwd, encoding: "utf8", stdio: "pipe" },
			)
		const query = (...args: string[]): Effect.Success<ReturnType<typeof graphReport>> =>
			JSON.parse(run(...args, "--json"))
		const focused = query("--focus", "OrderRepository")
		expect(focused.matches).toEqual(["packages/core/src/storage.ts#OrderRepository"])
		expect(focused.nodes).toHaveLength(3)
		expect(focused.consumers).toHaveLength(2)
		expect(focused.writes).toMatchObject([{ table: "Orders", operation: "update" }])
		expect(focused.edges.find((e) => e.source.endsWith("#BillingService"))?.sites).toMatchObject([
			{ via: "yield*" },
			{ via: "serviceOption" },
		])
		expect(() => query("--focus", "Reader")).toThrow("qualified")
		expect(() => query("--graph", "all", "--min-deps", "1")).toThrow("require --graph split")
		expect(() => query("--graph", "split", "--limit", "0")).toThrow("must be positive")
		const split = query("--graph", "split", "--min-deps", "2")
		expect(split.matches).toEqual(focused.matches)
		expect(split.edges).toHaveLength(2)
		const issues = query("--graph", "issues", "--limit", "1")
		expect(issues.totalMatches).toBe(3)
		expect(issues.matches).toEqual(focused.matches)
		expect(issues.nodes[0]?.findings.map((f) => f.rule)).toContain("repository-dependency")
		const result: ReturnType<typeof jsonReport> = JSON.parse(run("--json"))
		expect(result.files).toBe(7)
		expect(result.services).toHaveLength(7)
		expect(result.consumers.map((a) => a.via)).toEqual(["yield*", "use", "serviceOption", "make", "pipe"])
		expect(result.findings.map((f) => f.rule)).toEqual([
			"direct-storage",
			"direct-storage",
			"direct-storage",
			"repository-dependency",
			"shared-write",
			"cycle",
		])
		expect(result.findings.at(-2)?.message).toContain("OrderRepository")
		expect(result.findings.at(-2)?.message).toContain("Orders")
		expect(run("--tree", "Unrelated").trim()).toMatch(
			/^Unrelated at packages\/core\/src\/billing\.ts:[1-9]\d*$/,
		)
		expect(() => run("--tree", "Reader")).toThrow("qualified")
		const output = run("--tree", "packages/core/src/billing.ts#Reader")
		expect(output).toContain("  BillingService (yield*")
		expect(output).toContain("    OrderRepository (yield*")
		expect(output).toContain("      Database (yield*")
		expect(output).toContain("[see above]")
		expect(result.services.find((s) => s.name === "BillingService")?.accesses.map((a) => a.via)).toEqual([
			"yield*",
			"serviceOption",
		])
		expect(run()).toContain("7 Effect keys, 5 service dependencies")
		expect(() => run("--tree", "Reader", "--json")).toThrow("Choose either")
		expect(() => run("--html", "--json")).toThrow("Choose either")
		expect(() => run("--html", "--tree", "Reader")).toThrow("qualified")
		const rootId = "packages/core/src/billing.ts#Reader"
		// Track both scanned and out-of-scope files. Leave static.ts untracked but visible to tsrs.
		write("docs/setup & usage.md", "Never embed this file content")
		execFileSync("git", ["init", "--quiet"], { cwd })
		execFileSync("git", ["add", "apps", "docs", "packages/core/src/billing.ts"], { cwd })
		const html = run("--html", "--tree", rootId)
		expect(html).toStartWith("<!doctype html>")
		expect(html).not.toContain("</script><script>$&")
		const embedded = html.split('id="report">')[1]?.split("</script>")[0]
		expect(html).not.toContain("Never embed this file content")
		const data: typeof result & { root: string; scanned: string[]; otherFiles: string[] } = JSON.parse(
			embedded ?? "",
		)
		expect(data.scanned).toHaveLength(result.files)
		expect(data.scanned).toContain("packages/core/src/static.ts")
		expect(data.otherFiles).toEqual(["apps/api/src/routes/orders.test.ts", "docs/setup & usage.md"])
		expect(data.root).toBe(rootId)
		expect(data.services).toEqual(result.services)
		expect(data.findings).toMatchObject([
			{ serviceId: "packages/core/src/storage.ts#Database" },
			{ serviceId: "packages/core/src/storage.ts#OrderRepository" },
			{ serviceId: "packages/core/src/storage.ts#OrderRepository" },
			{ serviceId: "packages/core/src/storage.ts#OrderRepository" },
			{ serviceId: "packages/core/src/billing.ts#BillingService" },
			{ serviceId: "packages/core/src/storage.ts#OrderRepository" },
		])
		const control = result.services.find((s) => s.name === "LocalControl")
		expect(control?.implementations).toMatchObject([{ file: "packages/core/src/static.ts", lines: 4 }])
		expect(control?.accesses).toMatchObject([
			{ target: "packages/core/src/billing.ts#Unrelated", via: "yield*" },
		])
		expect(result.consumers.filter((access) => access.file.endsWith("/static.ts"))).toMatchObject([
			{ target: "packages/core/src/static.ts#LocalControl", via: "make" },
			{ target: "packages/core/src/billing.ts#Unrelated", via: "pipe" },
		])
	} finally {
		rmSync(cwd, { recursive: true, force: true })
	}
}, 30_000)

function service(name: string): Service {
	return { file: "app.ts", line: 1, id: name, name, key: name, implementations: [] }
}

test("split suggestions use distinct dependencies and the largest individual factory", () => {
	function findings(distinct: number, lines: number) {
		const graph = Graph.directed<Service, Access>((draft) => {
			const root = Graph.addNode(draft, {
				...service("App"),
				implementations: [
					{ file: "live.ts", line: 5, lines },
					{ file: "mock.ts", line: 1, lines: 20 },
				],
			})
			for (let i = 0; i < distinct; i++) {
				const target = "Dependency" + i
				const dep = Graph.addNode(draft, service(target))
				for (const via of ["yield*", "serviceOption"]) {
					Graph.addEdge(draft, root, dep, { file: "app.ts", line: 2, via, target })
				}
			}
		})
		return review({ files: 1, graph, consumers: [], writes: [] })
	}
	expect(findings(9, 999)).toEqual([])
	expect(findings(10, 999)).toMatchObject([{ rule: "split", file: "live.ts", line: 5 }])
	expect(findings(0, 1000)).toMatchObject([{ rule: "split", file: "live.ts", line: 5 }])
})

test("finds independent cycles and self-loops without treating a shared dependency as a cycle", () => {
	const graph = Graph.directed<Service, Access>((draft) => {
		const a = Graph.addNode(draft, service("A"))
		const b = Graph.addNode(draft, service("B"))
		const c = Graph.addNode(draft, service("C"))
		const edge = (from: number, to: number, target: string, line: number) =>
			Graph.addEdge(draft, from, to, { target, via: "yield*", file: "graph.ts", line })
		edge(a, b, "B", 1)
		edge(b, a, "A", 2)
		edge(a, c, "C", 3)
		edge(b, c, "C", 4)
		edge(c, c, "C", 5)
	})
	const findings = review({ files: 1, graph, consumers: [], writes: [] })
	expect(findings).toHaveLength(2)
	expect(findings).toContainEqual({ rule: "cycle", file: "graph.ts", line: 5, message: "C → C" })
	expect(findings).toContainEqual({ rule: "cycle", file: "graph.ts", line: 2, message: "A → B → A" })
	expect(Effect.runSync(tree(graph, "A")).match(/\[see above\]/g)).toHaveLength(3)
})
