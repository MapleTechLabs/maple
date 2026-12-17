import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, posix, resolve, win32 } from "node:path"
import { Effect, Graph } from "effect"
import { indexGraph, queryGraph } from "./lib/effect-graph.mjs"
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
					yield* Effect.map(Billing.Unrelated, (value) => value)
					return {}
				})
				static readonly layer = Layer.effect(this, this.make)
			}
			export const open = LocalControl.make.pipe(Effect.scoped)
			export const read = Billing.Unrelated.pipe(Effect.asVoid)
			export const bound = Effect.flatMap(LocalControl, () => Effect.void)
			function shadow(Effect: any) { return Effect.map(Billing.Unrelated, () => 1) }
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
		const focusedText = run("--focus", "OrderRepository")
		for (const consumer of focused.consumers ?? []) {
			expect(focusedText).toContain(consumer.via + " " + consumer.file + ":" + consumer.line)
		}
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
		const rebuilt = indexGraph(result.services, result.findings, result.writes)
		const exportedIssues = queryGraph(rebuilt, { mode: "issues", limit: 1 })
		expect(exportedIssues.total).toBe(issues.totalMatches)
		expect(exportedIssues.results.map((s) => s.id)).toEqual(issues.matches)
		expect(rebuilt.services.flatMap((s) => s.issues)).toHaveLength(result.findings.length)
		expect(result.files).toBe(7)
		expect(result.services).toHaveLength(7)
		expect(result.consumers.map((a) => a.via)).toEqual([
			"yield*",
			"use",
			"serviceOption",
			"make",
			"pipe",
			"flatMap",
		])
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
			{ target: "packages/core/src/billing.ts#Unrelated", via: "map" },
		])
		expect(result.consumers.filter((access) => access.file.endsWith("/static.ts"))).toMatchObject([
			{ target: "packages/core/src/static.ts#LocalControl", via: "make" },
			{ target: "packages/core/src/billing.ts#Unrelated", via: "pipe" },
			{ target: "packages/core/src/static.ts#LocalControl", via: "flatMap" },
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
	expect(findings).toContainEqual({
		serviceId: "C",
		rule: "cycle",
		file: "graph.ts",
		line: 5,
		message: "C → C",
	})
	expect(findings).toContainEqual({
		serviceId: "B",
		rule: "cycle",
		file: "graph.ts",
		line: 2,
		message: "A → B → A",
	})
	expect(Effect.runSync(tree(graph, "A")).match(/\[see above\]/g)).toHaveLength(3)
})

function withFixture(setup: (write: (path: string, text: string) => void) => void) {
	const root = resolve(import.meta.dir, "..")
	const cwd = mkdtempSync(join(root, ".effect-audit-"))
	function write(path: string, text: string) {
		const file = join(cwd, path)
		mkdirSync(dirname(file), { recursive: true })
		writeFileSync(file, text)
	}
	copyFileSync(join(root, "tsconfig.effect-audit.json"), join(cwd, "tsconfig.effect-audit.json"))
	setup(write)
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
	const cleanup = () => rmSync(cwd, { recursive: true, force: true })
	return { cwd, run, query, cleanup }
}

test("attributes helper and static raw SQL writes, surfaces multi-writer tables without a Repository, and avoids ambiguous guesses", () => {
	const fixture = withFixture((write) => {
		write(
			"packages/db/src/tables/domain.ts",
			`
			import * as PG from "@maple-dev/effect-orm/postgres"
			export const ScrapeTargets = PG.table("scrape_targets", {})
			export const AlertDestinations = PG.table("alert_destinations", {})
			export const Orders = PG.table("orders", {})
			export const AuditLogs = PG.table("audit_logs", {})
		`,
		)
		write(
			"packages/backend/src/services/integrations/scrape-helpers.ts",
			`
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { AuditLogs, ScrapeTargets } from "../../../../db/src/tables/domain"
			export const updateTargetViaHelper = () => PG.update(ScrapeTargets)
			// Uncalled helper must remain unattributed (never guessed).
			export const uncalledDelete = () => PG.deleteFrom(ScrapeTargets)
			// Exceeds MAX_HELPER_DEPTH (6 hops) so must remain unattributed.
			const hop7 = () => PG.insertInto(AuditLogs)
			const hop6 = () => hop7()
			const hop5 = () => hop6()
			const hop4 = () => hop5()
			const hop3 = () => hop4()
			const hop2 = () => hop3()
			export const hop1 = () => hop2()
			// Dynamic callback cannot be statically resolved to an owner.
			export const runDynamic = (fn: () => unknown) => fn()
		`,
		)
		write(
			"packages/backend/src/services/integrations/ScrapeTargetsService.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { AuditLogs, ScrapeTargets } from "../../../../db/src/tables/domain"
			import { hop1, runDynamic } from "./scrape-helpers"
			// Same-file helper NOT called by ScrapeTargetsService must not be guessed as owned by it.
			export const unusedSameFileHelper = () => PG.deleteFrom(AuditLogs)
			export class ScrapeTargetsService extends Context.Service<ScrapeTargetsService>()("scrape-targets", {
				make: Effect.gen(function* () {
					PG.insertInto(ScrapeTargets)
					hop1()
					runDynamic(() => 1)
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/integrations/ScrapeTargetRuntimeService.ts",
			`
			import { Context, Effect } from "effect"
			import * as Orm from "@maple-dev/effect-orm/database"
			export class ScrapeTargetRuntimeService extends Context.Service<ScrapeTargetRuntimeService>()("scrape-runtime", {
				make: Effect.gen(function* () {
					const id = "t1"
					const dynamicTable = Orm.sql.identifier("scrape_targets")
					// Positive: static raw SQL UPDATE with alias (like timestamp-guarded scrape_targets update).
					Orm.sql\`
						UPDATE scrape_targets AS t SET
							updated_at = now()
						WHERE t.id = \${id};
						UPDATE scrape_targets SET updated_at = now() WHERE id IS NULL
					\`
					// Positive CTE INSERT + negative ON CONFLICT DO UPDATE (must emit only insertInto, not update).
					Orm.sql\`
						WITH guard AS (SELECT 1)
						INSERT INTO audit_logs (id) VALUES (\${id})
						ON CONFLICT (id) DO UPDATE SET id = excluded.id
					\`
					// Negatives: dynamic table, read-only FOR UPDATE, string/comment SQL, unknown table, non-ORM template.
					Orm.sql\`UPDATE \${dynamicTable} SET x = 1\`
					Orm.sql\`SELECT id FROM scrape_targets FOR UPDATE\`
					Orm.sql\`SELECT 'UPDATE scrape_targets SET x = 1' -- DELETE FROM scrape_targets\`
					Orm.sql\`UPDATE session SET running = 1\`
					const plain = \`UPDATE scrape_targets SET x = 1\`
					void plain
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/integrations/ScrapeHelperCaller.ts",
			`
			import { Context, Effect } from "effect"
			import { updateTargetViaHelper } from "./scrape-helpers"
			export class ScrapeHelperCaller extends Context.Service<ScrapeHelperCaller>()("scrape-caller", {
				make: Effect.gen(function* () {
					updateTargetViaHelper()
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/alerts/AlertDestinationsService.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { AlertDestinations } from "../../../../db/src/tables/domain"
			export class AlertDestinationsService extends Context.Service<AlertDestinationsService>()("alert-dest", {
				make: Effect.gen(function* () {
					PG.update(AlertDestinations)
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/auth/MembershipRevocationService.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { AlertDestinations } from "../../../../db/src/tables/domain"
			const revokeDestinationEffect = Effect.gen(function* () {
				PG.deleteFrom(AlertDestinations)
			})
			export class MembershipRevocationService extends Context.Service<MembershipRevocationService>()("revocation", {
				make: Effect.gen(function* () {
					yield* revokeDestinationEffect
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/orders/OrderRepository.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { Orders } from "../../../../db/src/tables/domain"
			// Transactional helper in the repository's own file stays review evidence, not a strict violation.
			export const clearOrdersTx = () => PG.deleteFrom(Orders)
			export class OrderRepository extends Context.Service<OrderRepository>()("order-repo", {
				make: Effect.gen(function* () {
					PG.insertInto(Orders)
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/orders/OrderCleanerService.ts",
			`
			import { Context, Effect } from "effect"
			import { clearOrdersTx } from "./OrderRepository"
			export class OrderCleanerService extends Context.Service<OrderCleanerService>()("order-cleaner", {
				make: Effect.gen(function* () {
					clearOrdersTx()
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/billing/RogueBillingService.ts",
			`
			import { Context, Effect } from "effect"
			import * as Orm from "@maple-dev/effect-orm/database"
			export class RogueBillingService extends Context.Service<RogueBillingService>()("rogue-billing", {
				make: Effect.gen(function* () {
					Orm.sql\`UPDATE orders SET total = 0\`
					return {}
				}),
			}) {}
		`,
		)
	})
	try {
		const report: ReturnType<typeof jsonReport> = JSON.parse(fixture.run("--json"))

		// Only RogueBillingService bypassing OrderRepository triggers a strict shared-write guardrail.
		expect(report.findings).toHaveLength(1)
		expect(report.findings[0]).toMatchObject({
			rule: "shared-write",
			file: "packages/backend/src/services/billing/RogueBillingService.ts",
		})
		expect(report.findings[0]?.message).toContain("raw SQL update")
		expect(report.findings[0]?.message).toContain("OrderRepository")

		// All three multi-writer tables are surfaced with accurate classifications.
		expect(report.writeSiteCount).toBe(13)
		const byTable = new Map(report.sharedTables.map((t) => [t.table, t]))
		expect(byTable.get("Orders")).toMatchObject({
			classification: "repository-violation",
			severity: "violation",
			writerCount: 3,
		})
		expect(byTable.get("AlertDestinations")).toMatchObject({
			classification: "cross-domain-review",
			severity: "review",
			domains: ["backend/alerts", "backend/auth"],
			writerCount: 2,
		})
		expect(byTable.get("ScrapeTargets")).toMatchObject({
			classification: "same-domain-review",
			severity: "review",
			domains: ["backend/integrations"],
			writerCount: 3,
			siteCount: 5,
		})

		// Raw SQL & helper attribution details on focused service.
		const runtimeFocus = fixture.query("--focus", "ScrapeTargetRuntimeService")
		expect(runtimeFocus.writes).toMatchObject([
			{ table: "ScrapeTargets", operation: "update", source: "raw-sql" },
			{ table: "ScrapeTargets", operation: "update", source: "raw-sql" },
			{ table: "AuditLogs", operation: "insertInto", source: "raw-sql" },
		])
		expect(runtimeFocus.sharedTables).toMatchObject([
			{ table: "ScrapeTargets", classification: "same-domain-review", writerCount: 3 },
		])

		// Negative checks: uncalled helper, same-file uncalled helper, and >6-hop helper remain unattributed.
		const unowned = report.writes.filter((w) => !w.owner)
		expect(unowned).toHaveLength(3)
		expect(report.limitations.unattributedWrites).toBe(3)
		expect(
			report.writes.filter((w) => w.owner?.endsWith("#ScrapeTargetsService")).map((w) => w.table),
		).toEqual(["ScrapeTargets"])

		// Helper call-chain evidence is preserved.
		const helperWrite = report.writes.find((w) => w.owner?.endsWith("#ScrapeHelperCaller"))
		expect(helperWrite).toMatchObject({
			table: "ScrapeTargets",
			operation: "update",
			helper: "updateTargetViaHelper",
		})
		expect(helperWrite?.callChain).toHaveLength(1)

		// Yield* Effect-value helper attribution works for MembershipRevocationService.
		const revokeWrite = report.writes.find((w) => w.owner?.endsWith("#MembershipRevocationService"))
		expect(revokeWrite).toMatchObject({
			table: "AlertDestinations",
			operation: "deleteFrom",
			helper: "revokeDestinationEffect",
		})

		// --graph writes ranks violation -> cross-domain -> same-domain and supports table search.
		const writesGraph = fixture.query("--graph", "writes")
		expect(writesGraph.sharedTables?.map((t) => t.table)).toEqual([
			"Orders",
			"AlertDestinations",
			"ScrapeTargets",
		])
		const filteredWrites = fixture.query("--graph", "writes", "--search", "ScrapeTargets")
		expect(filteredWrites.sharedTables?.map((t) => t.table)).toEqual(["ScrapeTargets"])
		expect(fixture.run("--graph", "writes", "--search", "ScrapeTargets")).toContain(
			"[same-domain-review] ScrapeTargets",
		)
	} finally {
		fixture.cleanup()
	}
}, 30_000)

test("counts same-line statements and attributes only invoked callbacks", () => {
	const fixture = withFixture((write) => {
		write(
			"packages/db/src/tables/domain.ts",
			`
			import * as PG from "@maple-dev/effect-orm/postgres"
			export const Orders = PG.table("orders", {})
		`,
		)
		write(
			"packages/core/src/orders.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { sql } from "@maple-dev/effect-orm/database"
			import { Orders } from "../../db/src/tables/domain"
			const clear = () => [PG.deleteFrom(Orders), PG.deleteFrom(Orders)]
			const untouched = () => [PG.update(Orders), PG.update(Orders)]
			const insert = () => PG.insertInto(Orders)
			export class Writer extends Context.Service<Writer>()("writer", {
				make: Effect.gen(function* () {
					[1].map(clear)
					Effect.map(Effect.succeed(1), insert)
					sql\`SELECT $$ UPDATE orders SET x = 1 $$, $tag$ DELETE FROM orders $tag$;
						/* /* nested */ INSERT INTO orders DEFAULT VALUES; */
						UPDATE orders SET x = 2; UPDATE orders SET x = 3\`
					sql\`WITH "$tag$" AS (SELECT 1) UPDATE orders SET x = 4\`
					sql\`WITH "a""$tag$" AS (SELECT 1) UPDATE "orders" SET x = 5\`
					sql\`SELECT 1 AS "UPDATE orders SET x = 6"\`
					return {}
				}),
			}) {}
			export class Reader extends Context.Service<Reader>()("reader", {
				make: Effect.gen(function* () {
					[1].map(n => n, clear)
					;[1].forEach(() => {}, untouched)
					return {}
				}),
			}) {}
		`,
		)
	})
	try {
		const report: ReturnType<typeof jsonReport> = JSON.parse(fixture.run("--json"))
		expect(report.writeSiteCount).toBe(9)
		expect(new Set(report.writes.map((w) => w.offset)).size).toBe(9)
		expect(report.writes.filter((w) => !w.owner)).toHaveLength(2)
		expect(report.writes.filter((w) => w.owner?.endsWith("#Reader"))).toEqual([])
		expect(report.writes.filter((w) => w.owner?.endsWith("#Writer"))).toHaveLength(7)
		expect(report.writes.filter((w) => w.source === "raw-sql").map((w) => w.line)).toEqual([
			15, 15, 16, 17,
		])
	} finally {
		fixture.cleanup()
	}
}, 30_000)

test("detects Effect layer composition dependencies without sibling false positives or split count inflation", () => {
	const fixture = withFixture((write) => {
		write(
			"packages/core/src/layers.ts",
			`
			import { Context, Effect, Layer } from "effect"
			import { provide as supply } from "effect/Layer"

			export class Base extends Context.Service<Base>()("base", {
				make: Effect.succeed({ ok: true }),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			export class DepA extends Context.Service<DepA>()("dep-a", {
				make: Effect.succeed({ a: 1 }),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			export class DepB extends Context.Service<DepB>()("dep-b", {
				make: Effect.succeed({ b: 2 }),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			export class LeafEnv extends Context.Service<LeafEnv>()("leaf-env", {
				make: Effect.succeed({ env: "prod" }),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			// Helper performs the yield* outside the service factory so only Layer composition sees the edge.
			const readBase = Effect.gen(function* () {
				return yield* Base
			})
			const readDepA = Effect.gen(function* () {
				return yield* DepA
			})
			const readDepB = Effect.gen(function* () {
				return yield* DepB
			})
			const readLeafEnv = Effect.gen(function* () {
				return yield* LeafEnv
			})

			export class SiblingA extends Context.Service<SiblingA>()("sibling-a", {
				make: readBase,
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			export class SiblingB extends Context.Service<SiblingB>()("sibling-b", {
				make: Effect.succeed({ independent: true }),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			export class SiblingC extends Context.Service<SiblingC>()("sibling-c", {
				make: Effect.gen(function* () {
					return yield* readBase
				}),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			// SplitCheck has 1 direct dep (Base) + 2 layer-provision-only deps (DepA, DepB).
			export class SplitCheck extends Context.Service<SplitCheck>()("split-check", {
				make: Effect.gen(function* () {
					yield* Base
					yield* readDepA
					yield* readDepB
					return {}
				}),
			}) {
				static readonly layer = Layer.effect(this, this.make).pipe(
					Layer.provide([DepA.layer, DepB.layer]),
				)
			}

			// Transitive chain: Outer -> Middle -> TransitiveLeaf -> LeafEnv.
			export class TransitiveLeaf extends Context.Service<TransitiveLeaf>()("t-leaf", {
				make: readLeafEnv,
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}

			const readTransitiveLeaf = Effect.gen(function* () {
				return yield* TransitiveLeaf
			})
			export class Middle extends Context.Service<Middle>()("middle", {
				make: readTransitiveLeaf,
			}) {
				static readonly layer = Layer.effect(this, this.make).pipe(
					Layer.provide(TransitiveLeaf.layer),
				)
			}

			const readMiddle = Effect.gen(function* () {
				return yield* Middle
			})
			export class Outer extends Context.Service<Outer>()("outer", {
				make: readMiddle,
			}) {
				static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Middle.layer))
			}

			// Opaque multi-service layer: must not guess which member consumes Base.
			export class OpaqueA extends Context.Service<OpaqueA, {}>()("opaque-a") {}
			export class OpaqueB extends Context.Service<OpaqueB, {}>()("opaque-b") {}
			declare function makeOpaqueMerged(): Layer.Layer<OpaqueA | OpaqueB, never, Base>

			export const MergedApp = Layer.mergeAll(SiblingA.layer, SiblingB.layer, SiblingC.layer).pipe(
				Layer.provideMerge(Base.layer),
			)
			export const DataFirst = supply(Outer.layer, LeafEnv.layer)
			export const OpaqueProvided = makeOpaqueMerged().pipe(Layer.provide(Base.layer))
			export const Replaced = SiblingA.layer.pipe(() => SiblingC.layer, Layer.provide(Base.layer))
			export const Identity = Layer.merge(SiblingA.layer, SiblingC.layer).pipe(
				x => x,
				function (layer) { return (layer) },
				layer => { layer = (layer); return layer },
				Layer.provide(Base.layer),
			)
			declare const unknownStage: (input: typeof SiblingA.layer) => typeof SiblingB.layer
			export const Unknown = SiblingA.layer.pipe(unknownStage, Layer.provide(Base.layer))

			export class Deferred extends Context.Service<Deferred>()("deferred", {
				make: Effect.gen(function* () { return yield* readBase }),
			}) {
				static readonly layer = Layer.effect(this, this.make)
			}
			const alias = Deferred.layer
			export const TooDeep = ${"Layer.fresh(".repeat(15)}alias${")".repeat(15)}.pipe(Layer.provide(Base.layer))
			export const Shallow = alias.pipe(Layer.provide(Base.layer))
			const incoming = Layer.merge(SiblingA.layer, SiblingC.layer)
			type Choice = typeof incoming | typeof Deferred.layer
			export const Reassigned = incoming.pipe(
				(layer: Choice) => { layer = Deferred.layer; layer = layer; return layer },
				Layer.provide(Base.layer),
			)
			declare const replace: boolean
			export const Conditional = incoming.pipe(
				(layer: Choice) => { if (replace) layer = Deferred.layer; return layer },
				Layer.provide(Base.layer),
			)
		`,
		)
	})
	try {
		const splitCheck = fixture.query("--focus", "SplitCheck")
		const splitNode = splitCheck.nodes.find((n) => n.name === "SplitCheck")
		expect(splitNode).toMatchObject({
			dependencies: 1,
			provisionOnlyDependencies: 2,
			layerDependencies: 2,
		})
		const edgeByTarget = new Map(
			splitCheck.edges
				.filter((e) => e.source.endsWith("#SplitCheck"))
				.map((e) => [e.target.split("#")[1], e]),
		)
		expect(edgeByTarget.get("Base")).toMatchObject({ kind: "direct" })
		expect(edgeByTarget.get("DepA")).toMatchObject({
			kind: "layer-provision",
			sites: [],
			provisionSites: [{ via: "Layer.provide" }],
		})
		expect(edgeByTarget.get("DepB")).toMatchObject({
			kind: "layer-provision",
			sites: [],
			provisionSites: [{ via: "Layer.provide" }],
		})

		// Split review must NOT inflate dependency counts with provision-only edges.
		const splitQuery = fixture.query("--graph", "split", "--min-deps", "2")
		expect(splitQuery.matches).toEqual([])

		// Sibling merge + provideMerge: SiblingA gets both (direct hoisted make + provideMerge),
		// SiblingC gets layer-provision only, SiblingB gets nothing, and no sibling-to-sibling edges exist.
		const sibA = fixture.query("--focus", "SiblingA")
		expect(sibA.edges).toMatchObject([
			{
				source: "packages/core/src/layers.ts#SiblingA",
				target: "packages/core/src/layers.ts#Base",
				kind: "both",
				sites: [{ via: "yield*" }],
				provisionSites: [{ via: "Layer.provideMerge" }, { via: "Layer.provide" }],
			},
		])
		const sibC = fixture.query("--focus", "SiblingC")
		expect(sibC.edges).toMatchObject([
			{
				source: "packages/core/src/layers.ts#SiblingC",
				target: "packages/core/src/layers.ts#Base",
				kind: "layer-provision",
				sites: [],
				provisionSites: [
					{ via: "Layer.provideMerge" },
					{ via: "Layer.provide" },
					{ via: "Layer.provide" },
				],
			},
		])
		const deferred = fixture.query("--focus", "Deferred")
		// Only Shallow and Reassigned supply Deferred. A conditional replacement has no certain owner.
		expect(deferred.edges[0]?.provisionSites).toHaveLength(2)
		const sibB = fixture.query("--focus", "SiblingB")
		expect(sibB.edges).toEqual([])

		// Transitive chain: LeafEnv connects to TransitiveLeaf, NOT falsely to Outer or Middle.
		const outer = fixture.query("--focus", "Outer")
		expect(
			outer.edges.filter((e) => e.source.endsWith("#Outer")).map((e) => e.target.split("#")[1]),
		).toEqual(["Middle"])
		const leaf = fixture.query("--focus", "TransitiveLeaf")
		expect(
			leaf.edges.filter((e) => e.source.endsWith("#TransitiveLeaf")).map((e) => e.target.split("#")[1]),
		).toEqual(["LeafEnv"])

		// Opaque multi-service layer: neither OpaqueA nor OpaqueB gets a guessed edge to Base.
		expect(fixture.query("--focus", "OpaqueA").edges).toEqual([])
		expect(fixture.query("--focus", "OpaqueB").edges).toEqual([])
	} finally {
		fixture.cleanup()
	}
}, 30_000)
