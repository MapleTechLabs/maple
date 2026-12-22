import { expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, posix, resolve, win32 } from "node:path"
import { Effect, Graph } from "effect"
import { indexGraph, queryGraph } from "./lib/effect-graph.mjs"
import {
	graphReport,
	jsonReport,
	restoreSnapshot,
	review,
	scoreCheckFailures,
	scoreReport,
	tree,
	withCoverage,
} from "./effect-audit"
import {
	type Access,
	auditPath,
	type Factory,
	type Provision,
	type Service,
	type Write,
} from "./lib/effect-audit-scan"
import { type CoverageBaseline, optionalDomainReads, reviewCoverage } from "./lib/effect-coverage"
import {
	compareScoreReports,
	formatScoreReport,
	parseBaselineReport,
	scoreAudit,
	type ScoreReport,
} from "./lib/effect-score"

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
		const result: ReturnType<typeof jsonReport> = JSON.parse(run("--json"))
		const snapshot = Effect.runSync(restoreSnapshot(result, "fixture"))
		expect(jsonReport(snapshot)).toEqual(result)
		const query = (query: Parameters<typeof graphReport>[1]) =>
			Effect.runSync(graphReport(snapshot, query))
		const focused = query({ mode: "all", focus: "OrderRepository" })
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
		expect(() => query({ mode: "all", focus: "Reader" })).toThrow("qualified")
		expect(() => run("--graph", "all", "--min-deps", "1")).toThrow("require --graph split")
		expect(() => run("--graph", "split", "--limit", "0")).toThrow("must be positive")
		const split = query({ mode: "split", minDeps: 2 })
		expect(split.matches).toEqual(focused.matches)
		expect(split.edges).toHaveLength(2)
		const issues = query({ mode: "issues", limit: 1 })
		expect(issues.totalMatches).toBe(3)
		expect(issues.matches).toEqual(focused.matches)
		expect(issues.nodes[0]?.findings.map((f) => f.rule)).toContain("repository-dependency")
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
		expect(Effect.runSync(tree(snapshot.graph, "Unrelated")).trim()).toMatch(
			/^Unrelated at packages\/core\/src\/billing\.ts:[1-9]\d*$/,
		)
		expect(() => Effect.runSync(tree(snapshot.graph, "Reader"))).toThrow("qualified")
		const output = Effect.runSync(tree(snapshot.graph, "packages/core/src/billing.ts#Reader"))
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
}, 90_000)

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
}, 90_000)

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
		const snapshot = Effect.runSync(restoreSnapshot(JSON.parse(fixture.run("--json")), "layers"))
		const focus = (name: string) => Effect.runSync(graphReport(snapshot, { mode: "all", focus: name }))
		const splitCheck = focus("SplitCheck")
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
		const splitQuery = Effect.runSync(graphReport(snapshot, { mode: "split", minDeps: 2 }))
		expect(splitQuery.matches).toEqual([])

		// Sibling merge + provideMerge: SiblingA gets both (direct hoisted make + provideMerge),
		// SiblingC gets layer-provision only, SiblingB gets nothing, and no sibling-to-sibling edges exist.
		const sibA = focus("SiblingA")
		expect(sibA.edges).toMatchObject([
			{
				source: "packages/core/src/layers.ts#SiblingA",
				target: "packages/core/src/layers.ts#Base",
				kind: "both",
				sites: [{ via: "yield*" }],
				provisionSites: [{ via: "Layer.provideMerge" }, { via: "Layer.provide" }],
			},
		])
		const sibC = focus("SiblingC")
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
		const deferred = focus("Deferred")
		// Only Shallow and Reassigned supply Deferred. A conditional replacement has no certain owner.
		expect(deferred.edges[0]?.provisionSites).toHaveLength(2)
		const sibB = focus("SiblingB")
		expect(sibB.edges).toEqual([])

		// Transitive chain: LeafEnv connects to TransitiveLeaf, NOT falsely to Outer or Middle.
		const outer = focus("Outer")
		expect(
			outer.edges.filter((e) => e.source.endsWith("#Outer")).map((e) => e.target.split("#")[1]),
		).toEqual(["Middle"])
		const leaf = focus("TransitiveLeaf")
		expect(
			leaf.edges.filter((e) => e.source.endsWith("#TransitiveLeaf")).map((e) => e.target.split("#")[1]),
		).toEqual(["LeafEnv"])

		// Opaque multi-service layer: neither OpaqueA nor OpaqueB gets a guessed edge to Base.
		expect(focus("OpaqueA").edges).toEqual([])
		expect(focus("OpaqueB").edges).toEqual([])
	} finally {
		fixture.cleanup()
	}
}, 30_000)

function makeServiceNode(file: string, name: string, lines = 80): Service {
	return {
		file,
		line: 1,
		id: `${file}#${name}`,
		name,
		key: `@test/${name}`,
		implementations: lines > 0 ? [{ file, line: 10, lines }] : [],
	}
}

test("scoring recommends stop for clean architecture with cohesive coordinators and legitimate collaboration", () => {
	const writes: Write[] = []
	const provisions: Provision[] = []
	const graph = Graph.directed<Service, Access>((draft) => {
		const db = Graph.addNode(
			draft,
			makeServiceNode("packages/backend/src/platform/Database.ts", "Database", 20),
		)
		Graph.addNode(draft, makeServiceNode("lib/cache/src/EdgeCache.ts", "EdgeCache", 20))

		// Same-domain 9-dep coordinator (8 same-domain providers + Database) -> must NOT be penalized.
		const sync = Graph.addNode(
			draft,
			makeServiceNode("packages/backend/src/services/cost/CostSyncService.ts", "CostSyncService", 420),
		)
		Graph.addEdge(draft, sync, db, {
			file: "packages/backend/src/services/cost/CostSyncService.ts",
			line: 20,
			via: "yield*",
			target: "packages/backend/src/platform/Database.ts#Database",
		})
		for (let i = 1; i <= 8; i++) {
			const providerFile = `packages/backend/src/services/cost/Provider${i}.ts`
			const provider = Graph.addNode(draft, makeServiceNode(providerFile, `CostProvider${i}`, 60))
			Graph.addEdge(draft, sync, provider, {
				file: "packages/backend/src/services/cost/CostSyncService.ts",
				line: 20 + i,
				via: "yield*",
				target: `${providerFile}#CostProvider${i}`,
			})
		}

		// Compact read-only cross-domain aggregator (8 deps across 5 external domains, 0 writes, 180 lines) -> must NOT be penalized.
		const aggFile = "packages/backend/src/services/security/PostureAggregator.ts"
		const agg = Graph.addNode(draft, makeServiceNode(aggFile, "PostureAggregator", 180))
		const domains = ["org", "billing", "alerts", "audit", "uptime", "slos", "cost", "errors"]
		for (let i = 0; i < domains.length; i++) {
			const d = domains[i]!
			const depFile = `packages/backend/src/services/${d}/${d}Reader.ts`
			const dep = Graph.addNode(draft, makeServiceNode(depFile, `${d}Reader`, 50))
			Graph.addEdge(draft, agg, dep, {
				file: aggFile,
				line: 15 + i,
				via: "yield*",
				target: `${depFile}#${d}Reader`,
			})
		}

		// Same-domain collaborating writers on ScrapeTargets -> 0 penalty.
		const mgmtFile = "packages/backend/src/services/integrations/ScrapeMgmt.ts"
		const runtimeFile = "packages/backend/src/services/integrations/ScrapeRuntime.ts"
		Graph.addNode(draft, makeServiceNode(mgmtFile, "ScrapeMgmt", 300))
		Graph.addNode(draft, makeServiceNode(runtimeFile, "ScrapeRuntime", 250))
		writes.push(
			{
				file: mgmtFile,
				line: 40,
				table: "ScrapeTargets",
				operation: "insertInto",
				owner: `${mgmtFile}#ScrapeMgmt`,
				source: "orm",
			},
			{
				file: runtimeFile,
				line: 50,
				table: "ScrapeTargets",
				operation: "update",
				owner: `${runtimeFile}#ScrapeRuntime`,
				source: "raw-sql",
			},
		)

		// Helper-mediated cross-domain table write (only 1 direct domain; other domain calls helper) -> 0 penalty.
		const alertFile = "packages/backend/src/services/alerts/AlertOwner.ts"
		const sloFile = "packages/backend/src/services/slos/SloCaller.ts"
		Graph.addNode(draft, makeServiceNode(alertFile, "AlertOwner", 200))
		Graph.addNode(draft, makeServiceNode(sloFile, "SloCaller", 120))
		writes.push(
			{
				file: alertFile,
				line: 30,
				table: "AlertRules",
				operation: "update",
				owner: `${alertFile}#AlertOwner`,
				source: "orm",
			},
			{
				file: alertFile,
				line: 90,
				table: "AlertRules",
				operation: "deleteFrom",
				owner: `${sloFile}#SloCaller`,
				helper: "deleteManagedRule",
				source: "orm",
			},
		)

		// Legitimate Layer.provide wiring on a facade.
		const facadeFile = "packages/backend/src/services/security/PostureFacade.ts"
		Graph.addNode(draft, makeServiceNode(facadeFile, "PostureFacade", 60))
		provisions.push({
			file: facadeFile,
			line: 65,
			source: `${facadeFile}#PostureFacade`,
			target: "lib/cache/src/EdgeCache.ts#EdgeCache",
			via: "Layer.provide",
		})
	})

	const first = scoreReport({ files: 20, graph, consumers: [], writes, provisions })
	const second = scoreReport({ files: 20, graph, consumers: [], writes, provisions })
	expect(first).toEqual(second)
	expect(first.action).toBe("stop")
	expect(first.stoppingRule.canAutoStop).toBe(true)
	expect(first.scores).toEqual({ overall: 100, hard: 100, advisory: 100 })
	expect(scoreCheckFailures(first)).toEqual([])
	expect(scoreCheckFailures({ ...first, scores: { ...first.scores, advisory: 99 } })).toEqual([
		"advisory score is 99/100 (required 100)",
	])
	expect(first.hard.violationCount).toBe(0)
	expect(first.advisory.context.sameDomainSharedTables).toBe(1)
	expect(first.advisory.context.helperMediatedCrossDomainTables).toBe(1)
	expect(first.advisory.context.retainedCoordinators.map((c) => c.name)).toEqual([
		"CostSyncService",
		"PostureAggregator",
	])
	expect(first.coverage.confidence).toBe("high")
	expect(first.reasons).toEqual([])
})

test("scoring recommends review for ambiguous advisory hotspots or low scan confidence", () => {
	// Case A: zero hard violations, but direct cross-domain table writes + a near-cliff stateful service.
	const writesA: Write[] = []
	const graphA = Graph.directed<Service, Access>((draft) => {
		const intFile = "packages/backend/src/services/integrations/VercelService.ts"
		const orgFile = "packages/backend/src/services/org/SourcesService.ts"
		const retFile = "packages/backend/src/services/retention/RetentionService.ts"
		const vercel = Graph.addNode(draft, makeServiceNode(intFile, "VercelService", 965))
		const org = Graph.addNode(draft, makeServiceNode(orgFile, "SourcesService", 320))
		Graph.addNode(draft, makeServiceNode(retFile, "RetentionService", 240))
		Graph.addEdge(draft, vercel, org, {
			file: intFile,
			line: 20,
			via: "yield*",
			target: `${orgFile}#SourcesService`,
		})

		for (let i = 0; i < 10; i++) {
			writesA.push({
				file: intFile,
				line: 100 + i,
				table: "VercelDeployments",
				operation: "insertInto",
				owner: `${intFile}#VercelService`,
				source: "orm",
			})
		}
		writesA.push(
			{
				file: intFile,
				line: 200,
				table: "Sources",
				operation: "deleteFrom",
				owner: `${intFile}#VercelService`,
				source: "orm",
			},
			{
				file: orgFile,
				line: 80,
				table: "Sources",
				operation: "update",
				owner: `${orgFile}#SourcesService`,
				source: "orm",
			},
			{
				file: retFile,
				line: 90,
				table: "Sources",
				operation: "update",
				owner: `${retFile}#RetentionService`,
				source: "orm",
			},
		)
	})

	const reportA = scoreReport({ files: 10, graph: graphA, consumers: [], writes: writesA })
	expect(reportA.hard.passed).toBe(true)
	expect(reportA.hard.score).toBe(100)
	expect(reportA.action).toBe("review")
	expect(reportA.stoppingRule.canAutoStop).toBe(false)
	expect(reportA.advisory.categories.directCrossDomainWrites.count).toBe(1)
	expect(reportA.advisory.categories.serviceHotspots.count).toBe(1)
	expect(reportA.reasons.map((r) => `${r.tier}/${r.priority}:${r.subject}`)).toEqual([
		"advisory/high:Sources",
		"advisory/medium:VercelService",
	])
	expect(formatScoreReport(reportA)).toContain("Action: REVIEW")

	// Case B: clean hard + clean advisory, but an unattributed write targets a repository-owned table -> low confidence -> review.
	const repoFile = "packages/backend/src/services/orders/OrderRepository.ts"
	const graphB = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(repoFile, "OrderRepository", 150))
	})
	const writesB: Write[] = [
		{
			file: repoFile,
			line: 25,
			table: "Orders",
			operation: "insertInto",
			owner: `${repoFile}#OrderRepository`,
			source: "orm",
		},
		{
			file: "packages/backend/src/services/billing/dynamic-helper.ts",
			line: 42,
			table: "Orders",
			operation: "update",
			source: "orm",
		},
	]
	const reportB = scoreReport({ files: 4, graph: graphB, consumers: [], writes: writesB })
	expect(reportB.hard.score).toBe(100)
	expect(reportB.advisory.score).toBe(100)
	expect(reportB.coverage.confidence).toBe("low")
	expect(reportB.coverage.unattributedWritesOnRepoTables).toBe(1)
	expect(reportB.action).toBe("review")
	expect(reportB.stoppingRule.canAutoStop).toBe(false)
	expect(reportB.reasons.some((r) => r.tier === "coverage" && r.category === "scan-coverage")).toBe(true)

	// Case C: empty scan must never report high confidence or stop.
	const emptyGraph = Graph.directed<Service, Access>(() => {})
	const emptyReport = scoreReport({ files: 0, graph: emptyGraph, consumers: [], writes: [] })
	expect(emptyReport.coverage.confidence).toBe("low")
	expect(scoreCheckFailures(emptyReport)).toContain("scan confidence is low (required high)")
	expect(emptyReport.action).toBe("review")
	expect(emptyReport.stoppingRule.canAutoStop).toBe(false)
})

test("scoring recommends continue for hard guardrail violations and caps overall below clean codebases", () => {
	const repoFile = "packages/backend/src/services/orders/OrderRepository.ts"
	const billingFile = "packages/backend/src/services/billing/BillingService.ts"
	const dbFile = "packages/backend/src/platform/Database.ts"
	const graph = Graph.directed<Service, Access>((draft) => {
		const db = Graph.addNode(draft, makeServiceNode(dbFile, "Database", 20))
		const repo = Graph.addNode(draft, makeServiceNode(repoFile, "OrderRepository", 200))
		const billing = Graph.addNode(draft, makeServiceNode(billingFile, "BillingService", 1050))
		Graph.addEdge(draft, repo, billing, {
			file: repoFile,
			line: 18,
			via: "yield*",
			target: `${billingFile}#BillingService`,
		})
		Graph.addEdge(draft, billing, repo, {
			file: billingFile,
			line: 24,
			via: "yield*",
			target: `${repoFile}#OrderRepository`,
		})
		Graph.addEdge(draft, repo, db, {
			file: repoFile,
			line: 17,
			via: "yield*",
			target: `${dbFile}#Database`,
		})
	})
	const consumers: Access[] = [
		{ file: "apps/api/src/routes/orders.ts", line: 12, via: "yield*", target: `${dbFile}#Database` },
	]
	const writes: Write[] = [
		{
			file: repoFile,
			line: 40,
			table: "Orders",
			operation: "insertInto",
			owner: `${repoFile}#OrderRepository`,
			source: "orm",
		},
		{
			file: billingFile,
			line: 60,
			table: "Orders",
			operation: "update",
			owner: `${billingFile}#BillingService`,
			source: "orm",
		},
	]

	const report = scoreReport({ files: 5, graph, consumers, writes })
	expect(report.action).toBe("continue")
	expect(report.stoppingRule.canAutoStop).toBe(false)
	expect(report.hard.passed).toBe(false)
	expect(scoreCheckFailures(report).some((reason) => reason.startsWith("hard score"))).toBe(true)
	expect(report.hard.byRule).toEqual({
		cycle: 1,
		"shared-write": 1,
		"repository-dependency": 1,
		"direct-storage": 1,
		split: 1,
		other: 0,
	})
	expect(report.scores.overall).toBeLessThanOrEqual(49)
	expect(report.reasons[0]?.tier).toBe("hard")
	expect(report.reasons[0]?.priority).toBe("critical")
	// Strict split service must not be double-counted in advisory serviceHotspots.
	expect(report.advisory.categories.serviceHotspots.count).toBe(0)

	// Raw `--json` findings (including legacy ones omitting `serviceId`) must score identically to live `scoreReport`.
	const rawJson = jsonReport({ files: 5, graph, consumers, writes })
	const legacyRawJson = {
		...rawJson,
		findings: rawJson.findings.map(({ rule, file, line, message }) => ({ rule, file, line, message })),
	}
	const fromRaw = parseBaselineReport(legacyRawJson)
	expect(fromRaw.ok).toBe(true)
	if (fromRaw.ok) {
		expect(fromRaw.report.scores).toEqual(report.scores)
		expect(fromRaw.report.hard.strictSplitServiceIds).toEqual(report.hard.strictSplitServiceIds)
		expect(fromRaw.report.advisory.categories.serviceHotspots.count).toBe(0)
	}

	// Unknown hard rule goes to `other`, never mislabeled as `direct-storage`.
	const unknownRuleReport = scoreAudit({
		files: rawJson.files,
		services: rawJson.services,
		writes: rawJson.writes,
		findings: [{ rule: "future-rule", file: billingFile, line: 10, message: "Future boundary check" }],
		limitations: rawJson.limitations,
	})
	expect(unknownRuleReport.hard.byRule.other).toBe(1)
	expect(unknownRuleReport.hard.byRule["direct-storage"]).toBe(0)
})

test("baseline comparison catches per-finding swaps, private helpers, target-level layer shifts, and sprawl monotonicity", () => {
	const intFile = "packages/backend/src/services/integrations/BigService.ts"
	const orgFile = "packages/backend/src/services/org/OwnerService.ts"
	const extraDomainFiles = [
		"packages/backend/src/services/alerts/A.ts",
		"packages/backend/src/services/billing/B.ts",
		"packages/backend/src/services/auth/C.ts",
		"packages/backend/src/services/cost/D.ts",
		"packages/backend/src/services/slos/E.ts",
		"packages/backend/src/services/uptime/F.ts",
	]

	function buildSnapshot(opts: {
		bigLines: number
		directDepIndices: number[]
		provOnlyIndices: number[]
		crossWriteMode: "none" | "direct" | "private-helper"
		extraUnattributedWrite?: boolean
		addCycle?: boolean
		secondBigLines?: number
		addSiblingService?: boolean
	}) {
		const provisions: Provision[] = []
		const secondFile = "packages/backend/src/services/integrations/OtherService.ts"
		const graph = Graph.directed<Service, Access>((draft) => {
			const big = Graph.addNode(draft, makeServiceNode(intFile, "BigService", opts.bigLines))
			const owner = Graph.addNode(draft, makeServiceNode(orgFile, "OwnerService", 200))
			if (opts.secondBigLines !== undefined) {
				Graph.addNode(draft, makeServiceNode(secondFile, "OtherService", opts.secondBigLines))
			}
			if (opts.addSiblingService) {
				const sibFile = "packages/backend/src/services/integrations/BigServicePartB.ts"
				Graph.addNode(draft, makeServiceNode(sibFile, "BigServicePartB", 180))
			}
			const depNodes = extraDomainFiles.map((f, i) =>
				Graph.addNode(draft, makeServiceNode(f, `Dep${i}`, 40)),
			)
			for (let i = 0; i < 4; i++) {
				const sameFile = `packages/backend/src/services/integrations/Same${i}.ts`
				depNodes.push(Graph.addNode(draft, makeServiceNode(sameFile, `Same${i}`, 40)))
			}
			for (const idx of opts.directDepIndices) {
				const target = depNodes[idx]!
				const targetSvc = Graph.getNode(draft, target)
				if (targetSvc._tag === "Some") {
					Graph.addEdge(draft, big, target, {
						file: intFile,
						line: 20 + idx,
						via: "yield*",
						target: targetSvc.value.id,
					})
				}
			}
			for (const idx of opts.provOnlyIndices) {
				const target = depNodes[idx]!
				const targetSvc = Graph.getNode(draft, target)
				if (targetSvc._tag === "Some") {
					provisions.push({
						file: intFile,
						line: 100 + idx,
						source: `${intFile}#BigService`,
						target: targetSvc.value.id,
						via: "Layer.provide",
					})
				}
			}
			if (opts.addCycle) {
				Graph.addEdge(draft, big, owner, {
					file: intFile,
					line: 90,
					via: "yield*",
					target: `${orgFile}#OwnerService`,
				})
				Graph.addEdge(draft, owner, big, {
					file: orgFile,
					line: 91,
					via: "yield*",
					target: `${intFile}#BigService`,
				})
			}
		})
		const writes: Write[] = [
			{
				file: orgFile,
				line: 50,
				table: "SharedConfig",
				operation: "update",
				owner: `${orgFile}#OwnerService`,
				source: "orm",
			},
		]
		if (opts.crossWriteMode === "direct") {
			writes.push({
				file: intFile,
				line: 55,
				table: "SharedConfig",
				operation: "update",
				owner: `${intFile}#BigService`,
				source: "orm",
			})
		} else if (opts.crossWriteMode === "private-helper") {
			writes.push({
				file: intFile,
				line: 15,
				table: "SharedConfig",
				operation: "update",
				owner: `${intFile}#BigService`,
				helper: "privateUpdateConfig",
				source: "orm",
			})
		}
		if (opts.extraUnattributedWrite) {
			writes.push({
				file: "packages/backend/src/services/integrations/opaque.ts",
				line: 12,
				table: "SharedConfig",
				operation: "update",
				source: "orm",
			})
		}
		return scoreReport({ files: 12, graph, consumers: [], writes, provisions })
	}

	const baseline = buildSnapshot({
		bigLines: 960,
		directDepIndices: [0, 1, 2, 3, 6, 7, 8, 9],
		provOnlyIndices: [],
		crossWriteMode: "direct",
	})

	// 1. Clean improvement: narrowed BigService size and removed unmediated cross-domain write.
	const cleanAfter = buildSnapshot({
		bigLines: 520,
		directDepIndices: [0, 1, 2, 3],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const improved = compareScoreReports(baseline, cleanAfter, "before.json")
	expect(improved.verdict).toBe("improved")
	expect(improved.regressions).toEqual([])
	expect(improved.improvements.length).toBeGreaterThanOrEqual(2)

	// 2. Private same-domain helper extraction must NOT clear an unmediated cross-domain write.
	const privateHelperAfter = buildSnapshot({
		bigLines: 960,
		directDepIndices: [0, 1, 2, 3, 6, 7, 8, 9],
		provOnlyIndices: [],
		crossWriteMode: "private-helper",
	})
	expect(privateHelperAfter.advisory.categories.directCrossDomainWrites.count).toBe(1)
	expect(privateHelperAfter.scores.advisory).toBe(baseline.scores.advisory)
	expect(compareScoreReports(baseline, privateHelperAfter, "before.json").verdict).toBe("unchanged")

	// 3. Hidden-write regression: removed cross-domain write by hiding it as an unattributed write -> mixed.
	const hiddenWrite = buildSnapshot({
		bigLines: 520,
		directDepIndices: [0, 1, 2, 3],
		provOnlyIndices: [],
		crossWriteMode: "none",
		extraUnattributedWrite: true,
	})
	const mixed = compareScoreReports(baseline, hiddenWrite, "before.json")
	expect(mixed.verdict).toBe("mixed")
	expect(
		mixed.regressions.some((r) => r.axis === "coverage" && r.kind === "unattributed-writes-increased"),
	).toBe(true)

	// 4. Hard finding swap under the same rule (split on BigService -> split on OtherService) is regressed, never unchanged.
	const splitA = buildSnapshot({
		bigLines: 1050,
		secondBigLines: 200,
		directDepIndices: [0, 1],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const splitB = buildSnapshot({
		bigLines: 200,
		secondBigLines: 1050,
		directDepIndices: [0, 1],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const swappedHard = compareScoreReports(splitA, splitB, "split-a.json")
	expect(swappedHard.verdict).toBe("regressed")
	expect(swappedHard.regressions.some((r) => r.axis === "hard" && r.subject === "split")).toBe(true)

	// 5. Fixing one hard violation (split) while introducing a different hard violation (cycle) is regressed, never mixed.
	const fixedSplitAddedCycle = buildSnapshot({
		bigLines: 520,
		secondBigLines: 200,
		directDepIndices: [0, 1],
		provOnlyIndices: [],
		crossWriteMode: "none",
		addCycle: true,
	})
	const hardSwapCrossRule = compareScoreReports(splitA, fixedSplitAddedCycle, "split-a.json")
	expect(hardSwapCrossRule.verdict).toBe("regressed")
	expect(hardSwapCrossRule.regressions.some((r) => r.axis === "hard" && r.subject === "cycle")).toBe(true)

	// 6. Per-target Layer.provide shift caught even on a small 4-dep service, while unrelated provision does not false-positive.
	const smallBefore = buildSnapshot({
		bigLines: 200,
		directDepIndices: [0, 1, 2, 3],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const smallShifted = buildSnapshot({
		bigLines: 200,
		directDepIndices: [0, 1, 2],
		provOnlyIndices: [3],
		crossWriteMode: "none",
	})
	const smallUnrelatedProv = buildSnapshot({
		bigLines: 200,
		directDepIndices: [0, 1, 2],
		provOnlyIndices: [6],
		crossWriteMode: "none",
	})
	expect(
		compareScoreReports(smallBefore, smallShifted, "small.json").regressions.some(
			(r) => r.axis === "anti-gaming" && r.kind === "layer-provision-shift",
		),
	).toBe(true)
	expect(compareScoreReports(smallBefore, smallUnrelatedProv, "small.json").regressions).toEqual([])

	// 7. Sprawl severity worsening (4 -> 6 external domains) is regressed, and 7 -> 8 deps never lowers penalty.
	const sprawl4 = buildSnapshot({
		bigLines: 520,
		directDepIndices: [0, 1, 2, 3],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const sprawl6Deps7 = buildSnapshot({
		bigLines: 520,
		directDepIndices: [0, 1, 2, 3, 4, 5, 6],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const sprawl6Deps8 = buildSnapshot({
		bigLines: 520,
		directDepIndices: [0, 1, 2, 3, 4, 5, 6, 7],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	expect(compareScoreReports(sprawl4, sprawl6Deps7, "sprawl4.json").verdict).toBe("regressed")
	expect(sprawl6Deps8.scores.advisory).toBeLessThanOrEqual(sprawl6Deps7.scores.advisory)

	// 8. De-escalation from hard strict-split (1050 lines) down to advisory hotspot (940 lines) is improved.
	const deescalatedAfter = buildSnapshot({
		bigLines: 940,
		secondBigLines: 200,
		directDepIndices: [0, 1],
		provOnlyIndices: [],
		crossWriteMode: "none",
	})
	const deescalated = compareScoreReports(splitA, deescalatedAfter, "hard-before.json")
	expect(deescalated.verdict).toBe("improved")
	expect(deescalated.regressions).toEqual([])
	expect(deescalated.notes.some((n) => n.kind === "service-hotspot-deescalated")).toBe(true)

	// 9. Sibling service added when shrinking a hotspot emits an anti-gaming review note.
	const siblingSplit = buildSnapshot({
		bigLines: 520,
		directDepIndices: [0, 1, 2, 3],
		provOnlyIndices: [],
		crossWriteMode: "none",
		addSiblingService: true,
	})
	expect(
		compareScoreReports(baseline, siblingSplit, "before.json").notes.some(
			(n) => n.axis === "anti-gaming" && n.kind === "same-domain-service-added-on-shrink",
		),
	).toBe(true)

	// 10. Compact coordinator with 0 direct writes (only conservatively attributed helper writes) is retained with 0 penalty.
	const evalFile = "packages/backend/src/services/alerts/AlertEvaluation.ts"
	const evalGraph = Graph.directed<Service, Access>((draft) => {
		const ev = Graph.addNode(draft, makeServiceNode(evalFile, "AlertEvaluation", 87))
		for (let i = 0; i < 6; i++) {
			const dep = Graph.addNode(draft, makeServiceNode(extraDomainFiles[i]!, `Source${i}`, 40))
			Graph.addEdge(draft, ev, dep, {
				file: evalFile,
				line: 10 + i,
				via: "yield*",
				target: `${extraDomainFiles[i]}#Source${i}`,
			})
		}
		for (let i = 0; i < 2; i++) {
			const sameFile = `packages/backend/src/services/alerts/Local${i}.ts`
			const dep = Graph.addNode(draft, makeServiceNode(sameFile, `Local${i}`, 40))
			Graph.addEdge(draft, ev, dep, {
				file: evalFile,
				line: 20 + i,
				via: "yield*",
				target: `${sameFile}#Local${i}`,
			})
		}
	})
	const evalWrites: Write[] = Array.from({ length: 20 }, (_, i) => ({
		file: "packages/backend/src/services/alerts/alert-rule-operations.ts",
		line: 50 + i,
		table: "AlertIncidents",
		operation: "update",
		owner: `${evalFile}#AlertEvaluation`,
		helper: "makeAlertRuleOperations",
		source: "orm",
	}))
	const evalReport = scoreReport({ files: 10, graph: evalGraph, consumers: [], writes: evalWrites })
	expect(evalReport.advisory.categories.serviceHotspots.count).toBe(0)
	expect(evalReport.advisory.context.retainedCoordinators.map((c) => c.name)).toEqual(["AlertEvaluation"])
})

test("--score --check fails on a single missing owner even when the score and confidence are perfect", () => {
	const fixture = withFixture(() => {})
	try {
		const file = "packages/backend/src/services/org/ItemsService.ts"
		const graph = Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(file, "ItemsService"))
		})
		const snapshot = join(fixture.cwd, "writes.json")
		const run = (...args: string[]) => fixture.run("--score", "--snapshot", snapshot, "--json", ...args)
		const save = (writes: Write[]) =>
			writeFileSync(snapshot, JSON.stringify(jsonReport({ files: 1, graph, consumers: [], writes })))
		const write: Write = { file, line: 42, operation: "update", table: "Items", source: "orm" }
		save([{ ...write, owner: `${file}#ItemsService` }])
		expect(run("--check")).toBe(run())
		save([write])
		const report: ScoreReport = JSON.parse(run())
		expect(report.scores).toEqual({ overall: 100, hard: 100, advisory: 100 })
		expect(report.coverage.confidence).toBe("high")
		expect(report.action).toBe("stop")
		expect(() => run("--check")).toThrow(`${file}:42 update Items`)
		save([])
		expect(() => run("--check")).toThrow("scan found no write sites")
		expect(() => fixture.run("--check")).toThrow("--check requires --score")
	} finally {
		fixture.cleanup()
	}
}, 30_000)

test("CLI --score, --score --json, --limit and --baseline work end-to-end and preserve flag validation", () => {
	const fixture = withFixture((write) => {
		write(
			"packages/db/src/tables/items.ts",
			`
			import * as PG from "@maple-dev/effect-orm/postgres"
			export const Items = PG.table("items", {})
			export const Orders = PG.table("orders", {})
		`,
		)
		write(
			"packages/backend/src/services/org/ItemsService.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { Items, Orders } from "../../../../db/src/tables/items"
			export class ItemsService extends Context.Service<ItemsService>()("items", {
				make: Effect.gen(function* () {
					PG.insertInto(Items)
					PG.insertInto(Orders)
					return {}
				}),
			}) {}
		`,
		)
		write(
			"packages/backend/src/services/billing/BillingItemsService.ts",
			`
			import { Context, Effect } from "effect"
			import * as PG from "@maple-dev/effect-orm/postgres"
			import { Items, Orders } from "../../../../db/src/tables/items"
			export class BillingItemsService extends Context.Service<BillingItemsService>()("billing-items", {
				make: Effect.gen(function* () {
					PG.update(Items)
					PG.update(Orders)
					return {}
				}),
			}) {}
		`,
		)
	})
	try {
		const rawScoreJson = fixture.run("--score", "--json")
		const scoreBefore: ScoreReport = JSON.parse(rawScoreJson)
		expect(scoreBefore.hard.passed).toBe(true)
		expect(scoreBefore.advisory.categories.directCrossDomainWrites.count).toBe(2)
		expect(scoreBefore.totalReasons).toBe(2)
		expect(scoreBefore.reasons.map((r) => r.subject)).toEqual(["Items", "Orders"])

		const rawBaselinePath = join(fixture.cwd, "baseline raw.json")
		writeFileSync(rawBaselinePath, fixture.run("--json"))
		const fromSnapshot = (...args: string[]) =>
			fixture.run("--snapshot", rawBaselinePath, "--score", ...args)
		const scoreText = fromSnapshot()
		expect(() => fromSnapshot("--check", "--limit", "1")).toThrow("advisory score is 98/100")
		expect(scoreText).toContain(
			"Action: STOP  |  Overall: 99/100  |  Hard guardrails: 100/100 (0 violations)  |  Advisory: 98/100  |  Coverage: high",
		)
		expect(scoreText).toContain("Stopping rule (AUTO-STOP MET):")
		expect(scoreText).toContain("Ranked reasons (2 of 2):")
		expect(scoreText).toContain("[advisory/low] Items")
		expect(scoreText).toContain("[advisory/low] Orders")

		// Positive --limit caps both JSON and formatted text output while preserving totalReasons.
		const limitedJson: ScoreReport = JSON.parse(fromSnapshot("--json", "--limit", "1"))
		expect(limitedJson.totalReasons).toBe(2)
		expect(limitedJson.reasons).toHaveLength(1)
		expect(limitedJson.reasons[0]?.subject).toBe("Items")
		expect(limitedJson.reasons[0]?.evidence.followUpCommand).toBe(
			`bun run audit:effect --snapshot '${rawBaselinePath}' --graph writes --search Items`,
		)

		const limitedText = fromSnapshot("--limit", "1")
		expect(limitedText).toContain("Ranked reasons (1 of 2):")
		expect(limitedText).toContain("[advisory/low] Items")
		expect(limitedText).not.toContain("[advisory/low] Orders")
		expect(limitedText).toContain("… and 1 more")

		// Save both --score --json and full --json baselines.
		const scoreBaselinePath = join(fixture.cwd, "baseline-score.json")
		const badVersionPath = join(fixture.cwd, "baseline-bad-version.json")
		const malformedPath = join(fixture.cwd, "baseline-malformed.json")
		writeFileSync(scoreBaselinePath, rawScoreJson)
		writeFileSync(badVersionPath, JSON.stringify({ ...scoreBefore, schemaVersion: 99 }))
		writeFileSync(
			malformedPath,
			JSON.stringify({ schemaVersion: 1, action: "stop", scores: {}, hard: {} }),
		)

		expect(parseBaselineReport(JSON.parse(rawScoreJson)).ok).toBe(true)
		expect(parseBaselineReport({ invalid: true }).ok).toBe(false)
		expect(parseBaselineReport({ ...scoreBefore, schemaVersion: 99 }).ok).toBe(false)
		expect(parseBaselineReport({ schemaVersion: 1, action: "stop", scores: {}, hard: {} }).ok).toBe(false)
		expect(() => fixture.run("--score", "--baseline", badVersionPath)).toThrow(
			"Unsupported baseline schemaVersion",
		)
		expect(() => fixture.run("--score", "--baseline", malformedPath)).toThrow(
			"Invalid --score --json baseline",
		)

		// Fix the direct cross-domain writes by routing BillingItemsService through ItemsService instead.
		writeFileSync(
			join(fixture.cwd, "packages/backend/src/services/billing/BillingItemsService.ts"),
			`
			import { Context, Effect } from "effect"
			import { ItemsService } from "../org/ItemsService"
			export class BillingItemsService extends Context.Service<BillingItemsService>()("billing-items", {
				make: Effect.gen(function* () {
					yield* ItemsService
					return {}
				}),
			}) {}
		`,
		)

		const afterFromScore: ScoreReport = JSON.parse(
			fixture.run("--score", "--json", "--baseline", scoreBaselinePath),
		)
		expect(afterFromScore.action).toBe("stop")
		expect(afterFromScore.comparison?.verdict).toBe("improved")
		expect(afterFromScore.comparison?.deltas.directCrossDomainTables).toBe(-2)
		expect(afterFromScore.comparison?.regressions).toEqual([])

		// Raw --json baseline is also accepted seamlessly.
		const afterFromRaw: ScoreReport = JSON.parse(
			fixture.run("--score", "--json", "--baseline", rawBaselinePath),
		)
		expect(afterFromRaw.comparison?.verdict).toBe("improved")
		expect(fixture.run("--score", "--baseline", scoreBaselinePath)).toContain(
			"Baseline comparison (IMPROVED)",
		)

		// Flag validation errors.
		expect(() => fixture.run("--baseline", scoreBaselinePath)).toThrow("--baseline requires --score")
		expect(() => fixture.run("--score", "--graph", "all")).toThrow("--score only supports")
		expect(() => fixture.run("--score", "--limit", "0")).toThrow("must be positive")
	} finally {
		fixture.cleanup()
	}
}, 90_000)

test("scoring handles moved direct-storage sites, strict-split resizes, 899->900 monotonicity, helper mutation keys, consumer parity, combined low-confidence guidance, partial-shrink siblings, and 0-key CLI scans", () => {
	// 1. Moving a direct-storage read between route files or duplicating it in the same file is caught, while shifting line numbers stays unchanged.
	const dbFile = "packages/backend/src/platform/Database.ts"
	const repoAFile = "packages/backend/src/services/a/StorageRepository.ts"
	const repoBFile = "packages/backend/src/services/b/StorageRepository.ts"
	const storageGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(dbFile, "Database", 20))
		Graph.addNode(draft, makeServiceNode(repoAFile, "StorageRepository", 80))
		Graph.addNode(draft, makeServiceNode(repoBFile, "StorageRepository", 80))
	})
	const routeA = scoreReport({
		files: 4,
		graph: storageGraph,
		consumers: [
			{ file: "apps/api/src/routes/a.ts", line: 10, via: "yield*", target: `${dbFile}#Database` },
		],
		writes: [],
	})
	const routeAShifted = scoreReport({
		files: 4,
		graph: storageGraph,
		consumers: [
			{ file: "apps/api/src/routes/a.ts", line: 25, via: "yield*", target: `${dbFile}#Database` },
		],
		writes: [],
	})
	const routeB = scoreReport({
		files: 4,
		graph: storageGraph,
		consumers: [
			{ file: "apps/api/src/routes/b.ts", line: 10, via: "yield*", target: `${dbFile}#Database` },
		],
		writes: [],
	})
	const routeADup = scoreReport({
		files: 4,
		graph: storageGraph,
		consumers: [
			{ file: "apps/api/src/routes/a.ts", line: 10, via: "yield*", target: `${dbFile}#Database` },
			{ file: "apps/api/src/routes/a.ts", line: 30, via: "yield*", target: `${dbFile}#Database` },
		],
		writes: [],
	})
	expect(compareScoreReports(routeA, routeAShifted, "a.json").verdict).toBe("unchanged")
	expect(compareScoreReports(routeA, routeB, "a.json").verdict).toBe("regressed")
	expect(compareScoreReports(routeA, routeADup, "a.json").verdict).toBe("regressed")

	// 2. Ambiguous same-named StorageRepository in raw `--json` baseline recovers exact target from `consumers`.
	const ambigInput = {
		files: 4,
		graph: storageGraph,
		consumers: [
			{
				file: "apps/api/src/routes/items.ts",
				line: 15,
				via: "yield*",
				target: `${repoBFile}#StorageRepository`,
			},
		],
		writes: [],
	}
	const liveAmbig = scoreReport(ambigInput)
	const ambigRaw = jsonReport(ambigInput)
	const rawAmbig = parseBaselineReport({
		...ambigRaw,
		findings: ambigRaw.findings.map(({ rule, file, line, message }) => ({ rule, file, line, message })),
	})
	expect(rawAmbig.ok).toBe(true)
	if (rawAmbig.ok) {
		expect(compareScoreReports(rawAmbig.report, liveAmbig, "raw.json").verdict).toBe("unchanged")
		expect(rawAmbig.report.hard.findings[0]?.serviceId).toBe(`${repoBFile}#StorageRepository`)
	}

	// 3. Strict-split shrinking from 1,150 -> 1,050 lines keeps the same identity (no false hard regression).
	const makeBigGraph = (lines: number) =>
		Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode("packages/backend/src/services/org/Huge.ts", "Huge", lines))
		})
	const split1150 = scoreReport({ files: 2, graph: makeBigGraph(1150), consumers: [], writes: [] })
	const split1050 = scoreReport({ files: 2, graph: makeBigGraph(1050), consumers: [], writes: [] })
	expect(compareScoreReports(split1150, split1050, "1150.json").verdict).toBe("unchanged")

	// 4. Hotspot growing from 899 -> 900 lines (8 deps across 6 external domains, 0 writes) never drops penalty or flips to stop.
	const makeFanoutGraph = (lines: number) =>
		Graph.directed<Service, Access>((draft) => {
			const hubFile = "packages/backend/src/services/integrations/Hub.ts"
			const hub = Graph.addNode(draft, makeServiceNode(hubFile, "Hub", lines))
			const extDomains = ["alerts", "billing", "auth", "cost", "slos", "uptime"]
			for (let i = 0; i < extDomains.length; i++) {
				const f = `packages/backend/src/services/${extDomains[i]}/S${i}.ts`
				const n = Graph.addNode(draft, makeServiceNode(f, `S${i}`, 40))
				Graph.addEdge(draft, hub, n, {
					file: hubFile,
					line: 10 + i,
					via: "yield*",
					target: `${f}#S${i}`,
				})
			}
			for (let i = 0; i < 2; i++) {
				const f = `packages/backend/src/services/integrations/L${i}.ts`
				const n = Graph.addNode(draft, makeServiceNode(f, `L${i}`, 40))
				Graph.addEdge(draft, hub, n, {
					file: hubFile,
					line: 30 + i,
					via: "yield*",
					target: `${f}#L${i}`,
				})
			}
		})
	const fanout899 = scoreReport({ files: 10, graph: makeFanoutGraph(899), consumers: [], writes: [] })
	const fanout900 = scoreReport({ files: 10, graph: makeFanoutGraph(900), consumers: [], writes: [] })
	expect(fanout899.action).toBe("review")
	expect(fanout900.action).toBe("review")
	expect(fanout900.scores.advisory).toBeLessThanOrEqual(fanout899.scores.advisory)

	// 5. Shared helper mediation is keyed per mutation site, not per file.
	const helperFile = "packages/backend/src/services/integrations/helpers.ts"
	const intSvcFile = "packages/backend/src/services/integrations/IntSvc.ts"
	const billSvcFile = "packages/backend/src/services/billing/BillSvc.ts"
	const helperGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(intSvcFile, "IntSvc", 100))
		Graph.addNode(draft, makeServiceNode(billSvcFile, "BillSvc", 100))
	})
	const distinctHelperReport = scoreReport({
		files: 3,
		graph: helperGraph,
		consumers: [],
		writes: [
			{
				file: helperFile,
				line: 10,
				table: "Orders",
				operation: "update",
				owner: `${intSvcFile}#IntSvc`,
				helper: "privateIntHelper",
				source: "orm",
			},
			{
				file: helperFile,
				line: 30,
				table: "Orders",
				operation: "insertInto",
				owner: `${billSvcFile}#BillSvc`,
				helper: "otherHelperInSameFile",
				source: "orm",
			},
			{
				file: billSvcFile,
				line: 50,
				table: "Orders",
				operation: "deleteFrom",
				owner: `${billSvcFile}#BillSvc`,
				source: "orm",
			},
		],
	})
	expect(distinctHelperReport.advisory.categories.directCrossDomainWrites.count).toBe(1)

	// 6. Low confidence + high-priority advisory both failing keeps coverage guidance visible.
	const combinedRepoFile = "packages/backend/src/services/orders/OrderRepository.ts"
	const d1 = "packages/backend/src/services/alerts/W1.ts"
	const d2 = "packages/backend/src/services/billing/W2.ts"
	const d3 = "packages/backend/src/services/org/W3.ts"
	const combinedGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(combinedRepoFile, "OrderRepository", 100))
		Graph.addNode(draft, makeServiceNode(d1, "W1", 80))
		Graph.addNode(draft, makeServiceNode(d2, "W2", 80))
		Graph.addNode(draft, makeServiceNode(d3, "W3", 80))
	})
	const combinedReport = scoreReport({
		files: 5,
		graph: combinedGraph,
		consumers: [],
		writes: [
			{
				file: combinedRepoFile,
				line: 20,
				table: "Orders",
				operation: "insertInto",
				owner: `${combinedRepoFile}#OrderRepository`,
				source: "orm",
			},
			{
				file: "packages/backend/src/services/auth/unowned.ts",
				line: 12,
				table: "Orders",
				operation: "update",
				source: "orm",
			},
			{ file: d1, line: 20, table: "Shared", operation: "update", owner: `${d1}#W1`, source: "orm" },
			{ file: d2, line: 20, table: "Shared", operation: "update", owner: `${d2}#W2`, source: "orm" },
			{ file: d3, line: 20, table: "Shared", operation: "update", owner: `${d3}#W3`, source: "orm" },
		],
	})
	expect(combinedReport.action).toBe("review")
	expect(combinedReport.coverage.confidence).toBe("low")
	expect(combinedReport.advisory.highPriorityCount).toBe(1)
	expect(combinedReport.stoppingRule.summary.toLowerCase()).toContain("coverage")

	// 7. Partial hotspot shrink (960 -> 920 lines, still listed) with a new same-domain sibling emits the review note.
	const makePartialGraph = (lines: number, withSibling: boolean) =>
		Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(intSvcFile, "IntSvc", lines))
			if (withSibling) {
				Graph.addNode(
					draft,
					makeServiceNode(
						"packages/backend/src/services/integrations/IntHelperSvc.ts",
						"IntHelperSvc",
						80,
					),
				)
			}
		})
	const before960 = scoreReport({
		files: 2,
		graph: makePartialGraph(960, false),
		consumers: [],
		writes: [],
	})
	const after920 = scoreReport({ files: 3, graph: makePartialGraph(920, true), consumers: [], writes: [] })
	expect(
		compareScoreReports(before960, after920, "960.json").notes.some(
			(n) => n.axis === "anti-gaming" && n.kind === "same-domain-service-added-on-shrink",
		),
	).toBe(true)

	// 8. CLI --score reports low confidence on a project with 0 resolved Effect keys while --graph still errors.
	const emptyFixture = withFixture((write) => {
		write("packages/core/src/plain.ts", "export const answer = 42\n")
	})
	try {
		const emptyScore: ScoreReport = JSON.parse(emptyFixture.run("--score", "--json"))
		expect(emptyScore.coverage.confidence).toBe("low")
		expect(emptyScore.action).toBe("review")
		expect(emptyScore.stoppingRule.canAutoStop).toBe(false)
		expect(() => emptyFixture.run("--graph", "all")).toThrow("No Effect keys resolved")
	} finally {
		emptyFixture.cleanup()
	}
}, 30_000)

test("scoring handles shared-write op changes, third-domain private helpers, shell quoting, shared service cap, distinct write-site coverage, moved targets, flat-bucket shrink siblings, and nonnumeric schemaVersion", () => {
	// 1. Changing a non-owner shared-write from update -> deleteFrom on the same table keeps the same finding identity.
	const repoFile = "packages/backend/src/services/orders/OrderRepository.ts"
	const billingFile = "packages/backend/src/services/billing/BillingService.ts"
	const swGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(repoFile, "OrderRepository", 120))
		Graph.addNode(draft, makeServiceNode(billingFile, "BillingService", 120))
	})
	const swUpdate = scoreReport({
		files: 2,
		graph: swGraph,
		consumers: [],
		writes: [
			{
				file: repoFile,
				line: 20,
				table: "Orders",
				operation: "insertInto",
				owner: `${repoFile}#OrderRepository`,
				source: "orm",
			},
			{
				file: billingFile,
				line: 40,
				table: "Orders",
				operation: "update",
				owner: `${billingFile}#BillingService`,
				source: "orm",
			},
		],
	})
	const swDelete = scoreReport({
		files: 2,
		graph: swGraph,
		consumers: [],
		writes: [
			{
				file: repoFile,
				line: 20,
				table: "Orders",
				operation: "insertInto",
				owner: `${repoFile}#OrderRepository`,
				source: "orm",
			},
			{
				file: billingFile,
				line: 45,
				table: "Orders",
				operation: "deleteFrom",
				owner: `${billingFile}#BillingService`,
				source: "orm",
			},
		],
	})
	expect(compareScoreReports(swUpdate, swDelete, "update.json").verdict).toBe("unchanged")

	// 2. Moving a private helper into an unrelated third domain (not an owner domain, not shared) does NOT clear the advisory.
	const intFile = "packages/backend/src/services/integrations/IntWriter.ts"
	const billFile = "packages/backend/src/services/billing/BillWriter.ts"
	const thirdDomainHelper = "packages/backend/src/services/org/unrelated-helper.ts"
	const thirdHelperGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(intFile, "IntWriter", 100))
		Graph.addNode(draft, makeServiceNode(billFile, "BillWriter", 100))
	})
	const thirdHelperReport = scoreReport({
		files: 3,
		graph: thirdHelperGraph,
		consumers: [],
		writes: [
			{
				file: billFile,
				line: 20,
				table: "Invoices",
				operation: "insertInto",
				owner: `${billFile}#BillWriter`,
				source: "orm",
			},
			{
				file: thirdDomainHelper,
				line: 15,
				table: "Invoices",
				operation: "update",
				owner: `${intFile}#IntWriter`,
				helper: "privateHelperInOrg",
				source: "orm",
			},
		],
	})
	expect(thirdHelperReport.advisory.categories.directCrossDomainWrites.count).toBe(1)

	// Conversely, an owner-domain helper (where the owner domain writes via its own local helpers, as in backend/status-pages) IS mediated.
	const statusSvcFile = "packages/backend/src/services/status-pages/StatusPagesService.ts"
	const alertSvcFile = "packages/backend/src/services/alerts/AlertLifecycle.ts"
	const ownerHelperFile = "packages/backend/src/services/status-pages/auto-incidents.ts"
	const ownerHelperGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(statusSvcFile, "StatusPagesService", 120))
		Graph.addNode(draft, makeServiceNode(alertSvcFile, "AlertLifecycle", 120))
	})
	const ownerHelperReport = scoreReport({
		files: 3,
		graph: ownerHelperGraph,
		consumers: [],
		writes: [
			{
				file: statusSvcFile,
				line: 40,
				table: "StatusPageIncidents",
				operation: "insertInto",
				owner: `${statusSvcFile}#StatusPagesService`,
				helper: "makeIncidentManagement",
				source: "orm",
			},
			{
				file: ownerHelperFile,
				line: 205,
				table: "StatusPageIncidents",
				operation: "insertInto",
				owner: `${alertSvcFile}#AlertLifecycle`,
				helper: "openForFlowComponent",
				source: "orm",
			},
		],
	})
	expect(ownerHelperReport.advisory.categories.directCrossDomainWrites.count).toBe(0)
	expect(ownerHelperReport.advisory.context.helperMediatedCrossDomainTables).toBe(1)

	// 3. Follow-up inspect commands quote dynamic arguments containing spaces.
	const spacedFile = "packages/backend/src/services/org/Large Service.ts"
	const spacedGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(spacedFile, "Huge", 960))
	})
	const spacedReport = scoreReport({ files: 1, graph: spacedGraph, consumers: [], writes: [] })
	expect(spacedReport.reasons[0]?.evidence.followUpCommand).toBe(
		`bun run audit:effect --focus '${spacedFile}#Huge'`,
	)

	// 4. Moving a service from 7-dep sprawl into an already-saturated hotspot bucket (>= 35 pts) never raises advisory score.
	const makeSaturatedGraph = (moverDeps: number) =>
		Graph.directed<Service, Access>((draft) => {
			const extDomains = ["alerts", "billing", "auth", "cost", "slos", "uptime"]
			const extNodes = extDomains.map((d, i) => {
				const f = `packages/backend/src/services/${d}/Ext${i}.ts`
				return {
					id: `${f}#Ext${i}`,
					node: Graph.addNode(draft, makeServiceNode(f, `Ext${i}`, 40)),
				}
			})
			const localNodes = Array.from({ length: 4 }, (_, i) => {
				const f = `packages/backend/src/services/integrations/Loc${i}.ts`
				return {
					id: `${f}#Loc${i}`,
					node: Graph.addNode(draft, makeServiceNode(f, `Loc${i}`, 40)),
				}
			})
			// 8 existing high-penalty hotspots (each 960L + 8 deps across 6 external domains -> >= 5 pts each => >= 40 pts raw).
			for (let h = 0; h < 8; h++) {
				const hf = `packages/backend/src/services/integrations/Hot${h}.ts`
				const hn = Graph.addNode(draft, makeServiceNode(hf, `Hot${h}`, 960))
				for (const target of [...extNodes, localNodes[0]!, localNodes[1]!]) {
					Graph.addEdge(draft, hn, target.node, {
						file: hf,
						line: 20,
						via: "yield*",
						target: target.id,
					})
				}
			}
			// Mover: 520L with 6 external domains + (moverDeps - 6) local deps.
			const moverFile = "packages/backend/src/services/integrations/Mover.ts"
			const mover = Graph.addNode(draft, makeServiceNode(moverFile, "Mover", 520))
			const targets = [...extNodes, ...localNodes.slice(0, moverDeps - extNodes.length)]
			for (let i = 0; i < targets.length; i++) {
				Graph.addEdge(draft, mover, targets[i]!.node, {
					file: moverFile,
					line: 10 + i,
					via: "yield*",
					target: targets[i]!.id,
				})
			}
		})
	const satBefore = scoreReport({ files: 20, graph: makeSaturatedGraph(7), consumers: [], writes: [] })
	const satAfter = scoreReport({ files: 20, graph: makeSaturatedGraph(8), consumers: [], writes: [] })
	expect(satAfter.scores.advisory).toBeLessThanOrEqual(satBefore.scores.advisory)
	expect(
		satBefore.advisory.categories.directCrossDomainWrites.cappedPenalty +
			satBefore.advisory.categories.serviceHotspots.cappedPenalty +
			satBefore.advisory.categories.crossDomainCoupling.cappedPenalty,
	).toBe(satBefore.advisory.totalPenalty)
	expect(
		satAfter.advisory.categories.directCrossDomainWrites.cappedPenalty +
			satAfter.advisory.categories.serviceHotspots.cappedPenalty +
			satAfter.advisory.categories.crossDomainCoupling.cappedPenalty,
	).toBe(satAfter.advisory.totalPenalty)

	// 5. Coverage counts distinct writeSites so 16 callers of 1 helper mutation + 4 unattributed sites -> 1/5 (20%, low confidence, review).
	const sharedHelperFile = "packages/backend/src/services/org/shared-write.ts"
	const covWrites: Write[] = []
	const covGraph = Graph.directed<Service, Access>((draft) => {
		for (let i = 0; i < 16; i++) {
			const f = `packages/backend/src/services/org/Caller${i}.ts`
			Graph.addNode(draft, makeServiceNode(f, `Caller${i}`, 60))
			covWrites.push({
				file: sharedHelperFile,
				line: 10,
				offset: 120,
				table: "AuditLog",
				operation: "insertInto",
				owner: `${f}#Caller${i}`,
				helper: "writeAuditLog",
				source: "orm",
			})
		}
	})
	for (let i = 0; i < 4; i++) {
		covWrites.push({
			file: `packages/backend/src/services/org/unattributed-${i}.ts`,
			line: 20 + i,
			table: "OtherTable",
			operation: "update",
			source: "orm",
		})
	}
	const covReport = scoreReport({ files: 21, graph: covGraph, consumers: [], writes: covWrites })
	expect(covReport.coverage.totalWrites).toBe(5)
	expect(covReport.coverage.attributedWrites).toBe(1)
	expect(covReport.coverage.unattributedWrites).toBe(4)
	expect(covReport.coverage.confidence).toBe("low")
	expect(covReport.action).toBe("review")

	// 6. Moving a dependency target to another file in the same domain while shifting caller direct -> Layer.provide is caught.
	const callerFile = "packages/backend/src/services/integrations/Caller.ts"
	const oldTargetFile = "packages/backend/src/services/org/OldTarget.ts"
	const newTargetFile = "packages/backend/src/services/org/NewTarget.ts"
	const movedBeforeGraph = Graph.directed<Service, Access>((draft) => {
		const caller = Graph.addNode(draft, makeServiceNode(callerFile, "Caller", 120))
		const target = Graph.addNode(draft, makeServiceNode(oldTargetFile, "TargetService", 80))
		Graph.addEdge(draft, caller, target, {
			file: callerFile,
			line: 15,
			via: "yield*",
			target: `${oldTargetFile}#TargetService`,
		})
	})
	const movedAfterGraph = Graph.directed<Service, Access>((draft) => {
		Graph.addNode(draft, makeServiceNode(callerFile, "Caller", 120))
		Graph.addNode(draft, makeServiceNode(newTargetFile, "TargetService", 80))
	})
	const movedBefore = scoreReport({ files: 2, graph: movedBeforeGraph, consumers: [], writes: [] })
	const movedAfter = scoreReport({
		files: 2,
		graph: movedAfterGraph,
		consumers: [],
		writes: [],
		provisions: [
			{
				file: callerFile,
				line: 40,
				source: `${callerFile}#Caller`,
				target: `${newTargetFile}#TargetService`,
				via: "Layer.provide",
			},
		],
	})
	expect(
		compareScoreReports(movedBefore, movedAfter, "moved.json").regressions.some(
			(r) => r.axis === "anti-gaming" && r.kind === "layer-provision-shift",
		),
	).toBe(true)

	// 7. Hotspot shrinking within the same 1-pt penalty bucket (945 -> 905 lines, 0 deps) still emits sibling review note.
	const makeFlatBucketGraph = (lines: number, withSibling: boolean) =>
		Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(intFile, "IntWriter", lines))
			if (withSibling) {
				Graph.addNode(
					draft,
					makeServiceNode(
						"packages/backend/src/services/integrations/IntSibling.ts",
						"IntSibling",
						80,
					),
				)
			}
		})
	const flatBefore = scoreReport({
		files: 2,
		graph: makeFlatBucketGraph(945, false),
		consumers: [],
		writes: [],
	})
	const flatAfter = scoreReport({
		files: 3,
		graph: makeFlatBucketGraph(905, true),
		consumers: [],
		writes: [],
	})
	expect(flatBefore.advisory.signals.serviceHotspots[0]?.penalty).toBe(
		flatAfter.advisory.signals.serviceHotspots[0]?.penalty,
	)
	expect(
		compareScoreReports(flatBefore, flatAfter, "flat.json").notes.some(
			(n) => n.axis === "anti-gaming" && n.kind === "same-domain-service-added-on-shrink",
		),
	).toBe(true)

	// 8. Nonnumeric schemaVersion (including null-prototype / broken toString object) returns { ok: false } without throwing.
	const badSchemaResult = parseBaselineReport({ schemaVersion: { toString: null } })
	expect(badSchemaResult.ok).toBe(false)
	if (!badSchemaResult.ok) {
		expect(badSchemaResult.message).toContain("Invalid baseline schemaVersion")
	}

	// 9. Moving an existing hotspot, sprawl service, or cross-domain table writer to another file in the same domain compares as unchanged.
	const makeMovedAdvisorySnapshot = (hotspotFile: string, sprawlFile: string) => {
		const extDomains = ["alerts", "billing", "auth", "cost"]
		const otherWriterFile = "packages/backend/src/services/org/OrgWriter.ts"
		const graph = Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(hotspotFile, "BigService", 940))
			Graph.addNode(draft, makeServiceNode(otherWriterFile, "OrgWriter", 100))
			const sprawl = Graph.addNode(draft, makeServiceNode(sprawlFile, "SprawlService", 520))
			for (let i = 0; i < extDomains.length; i++) {
				const f = `packages/backend/src/services/${extDomains[i]}/Ext${i}.ts`
				const n = Graph.addNode(draft, makeServiceNode(f, `Ext${i}`, 40))
				Graph.addEdge(draft, sprawl, n, {
					file: sprawlFile,
					line: 10 + i,
					via: "yield*",
					target: `${f}#Ext${i}`,
				})
			}
		})
		const writes: Write[] = [
			{
				file: hotspotFile,
				line: 40,
				table: "SharedItems",
				operation: "update",
				owner: `${hotspotFile}#BigService`,
				source: "orm",
			},
			{
				file: otherWriterFile,
				line: 40,
				table: "SharedItems",
				operation: "insertInto",
				owner: `${otherWriterFile}#OrgWriter`,
				source: "orm",
			},
		]
		return scoreReport({ files: 8, graph, consumers: [], writes })
	}
	const movedAdvisoryBefore = makeMovedAdvisorySnapshot(
		"packages/backend/src/services/integrations/BigService.ts",
		"packages/backend/src/services/integrations/SprawlService.ts",
	)
	const movedAdvisoryAfter = makeMovedAdvisorySnapshot(
		"packages/backend/src/services/integrations/moved/BigService.ts",
		"packages/backend/src/services/integrations/moved/SprawlService.ts",
	)
	const movedAdvisoryDiff = compareScoreReports(movedAdvisoryBefore, movedAdvisoryAfter, "before.json")
	expect(movedAdvisoryDiff.verdict).toBe("unchanged")
	expect(movedAdvisoryDiff.regressions).toEqual([])
	expect(movedAdvisoryDiff.improvements).toEqual([])
})

test("scoring handles qualified shared-write and repository-dependency targets, unrounded 75% coverage threshold, saturated hard composite monotonicity, cross-domain key moves, and rising-penalty shrink siblings", () => {
	// 1. Switching Orders ownership between two same-named OrderRepository files produces distinct shared-write fingerprints.
	const repoA = "packages/backend/src/services/orders/OrderRepository.ts"
	const repoB = "packages/backend/src/services/orders-v2/OrderRepository.ts"
	const billingFile = "packages/backend/src/services/billing/BillingService.ts"
	const makeSharedWriteOwnerReport = (ownerFile: string) => {
		const graph = Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(ownerFile, "OrderRepository", 100))
			Graph.addNode(draft, makeServiceNode(billingFile, "BillingService", 100))
		})
		return scoreReport({
			files: 2,
			graph,
			consumers: [],
			writes: [
				{
					file: ownerFile,
					line: 20,
					table: "Orders",
					operation: "insertInto",
					owner: `${ownerFile}#OrderRepository`,
					source: "orm",
				},
				{
					file: billingFile,
					line: 40,
					table: "Orders",
					operation: "update",
					owner: `${billingFile}#BillingService`,
					source: "orm",
				},
			],
		})
	}
	const swOwnerA = makeSharedWriteOwnerReport(repoA)
	const swOwnerB = makeSharedWriteOwnerReport(repoB)
	expect(compareScoreReports(swOwnerA, swOwnerB, "owner-a.json").verdict).toBe("regressed")

	// 2. Switching a repository-dependency between two same-named BillingService files produces distinct fingerprints.
	const billA = "packages/backend/src/services/a/BillingService.ts"
	const billB = "packages/backend/src/services/b/BillingService.ts"
	const makeRepoDepReport = (targetFile: string) => {
		const graph = Graph.directed<Service, Access>((draft) => {
			const repo = Graph.addNode(draft, makeServiceNode(repoA, "OrderRepository", 100))
			const target = Graph.addNode(draft, makeServiceNode(targetFile, "BillingService", 100))
			Graph.addEdge(draft, repo, target, {
				file: repoA,
				line: 15,
				via: "yield*",
				target: `${targetFile}#BillingService`,
			})
		})
		return scoreReport({ files: 2, graph, consumers: [], writes: [] })
	}
	expect(
		compareScoreReports(makeRepoDepReport(billA), makeRepoDepReport(billB), "dep-a.json").verdict,
	).toBe("regressed")

	// 3. Unrounded 75% coverage threshold: 377/503 (74.9503%) is low confidence / review, while 375/500 (75%) is medium.
	const makeCoverageReport = (attributed: number, total: number) => {
		const svcFile = "packages/backend/src/services/org/OrgService.ts"
		const graph = Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(svcFile, "OrgService", 100))
		})
		const writes: Write[] = []
		for (let i = 0; i < attributed; i++) {
			writes.push({
				file: svcFile,
				line: 10 + i,
				table: "OrgAudit",
				operation: "insertInto",
				owner: `${svcFile}#OrgService`,
				source: "orm",
			})
		}
		for (let i = 0; i < total - attributed; i++) {
			writes.push({
				file: "packages/backend/src/services/org/unattributed.ts",
				line: 10 + i,
				table: "OrgAudit",
				operation: "insertInto",
				source: "orm",
			})
		}
		return scoreReport({ files: 2, graph, consumers: [], writes })
	}
	const below75 = makeCoverageReport(377, 503)
	const exact75 = makeCoverageReport(375, 500)
	expect(below75.coverage.confidence).toBe("low")
	expect(below75.action).toBe("review")
	expect(exact75.coverage.confidence).toBe("medium")

	// 4. Overall score never rises when a hotspot crosses into strict-split after hardScore is already 0.
	const dbFile = "packages/backend/src/platform/Database.ts"
	const makeSaturatedHardReport = (hubLines: number) => {
		const hubFile = "packages/backend/src/services/integrations/Hub.ts"
		const otherFile = "packages/backend/src/services/org/BigOther.ts"
		const extDomains = ["alerts", "billing", "auth", "cost", "slos", "uptime"]
		const graph = Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(dbFile, "Database", 20))
			Graph.addNode(draft, makeServiceNode(otherFile, "BigOther", 960))
			const hub = Graph.addNode(draft, makeServiceNode(hubFile, "Hub", hubLines))
			for (let i = 0; i < extDomains.length; i++) {
				const f = `packages/backend/src/services/${extDomains[i]}/S${i}.ts`
				const n = Graph.addNode(draft, makeServiceNode(f, `S${i}`, 40))
				Graph.addEdge(draft, hub, n, {
					file: hubFile,
					line: 10 + i,
					via: "yield*",
					target: `${f}#S${i}`,
				})
			}
			for (let i = 0; i < 2; i++) {
				const f = `packages/backend/src/services/integrations/L${i}.ts`
				const n = Graph.addNode(draft, makeServiceNode(f, `L${i}`, 40))
				Graph.addEdge(draft, hub, n, {
					file: hubFile,
					line: 30 + i,
					via: "yield*",
					target: `${f}#L${i}`,
				})
			}
		})
		const consumers: Access[] = Array.from({ length: 10 }, (_, i) => ({
			file: `apps/api/src/routes/r${i}.ts`,
			line: 10,
			via: "yield*",
			target: `${dbFile}#Database`,
		}))
		return scoreReport({ files: 20, graph, consumers, writes: [] })
	}
	const hardBefore = makeSaturatedHardReport(960)
	const hardAfter = makeSaturatedHardReport(1000)
	expect(hardBefore.hard.score).toBe(0)
	expect(hardAfter.hard.score).toBe(0)
	expect(hardAfter.scores.overall).toBeLessThanOrEqual(hardBefore.scores.overall)

	// 5. Cross-domain move of a service keeping its unique Effect key + caller shifting direct -> Layer.provide is caught.
	const callerFile = "packages/backend/src/services/integrations/Caller.ts"
	const orgDeclFile = "packages/backend/src/services/org/SharedSvc.ts"
	const billingDeclFile = "packages/backend/src/services/billing/SharedSvc.ts"
	const crossMoveBefore = scoreReport({
		files: 2,
		graph: Graph.directed<Service, Access>((draft) => {
			const caller = Graph.addNode(draft, makeServiceNode(callerFile, "Caller", 100))
			const target = Graph.addNode(draft, {
				...makeServiceNode(orgDeclFile, "SharedSvc", 80),
				key: "@maple/unique-shared-svc",
			})
			Graph.addEdge(draft, caller, target, {
				file: callerFile,
				line: 15,
				via: "yield*",
				target: `${orgDeclFile}#SharedSvc`,
			})
		}),
		consumers: [],
		writes: [],
	})
	const crossMoveAfter = scoreReport({
		files: 2,
		graph: Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(callerFile, "Caller", 100))
			Graph.addNode(draft, {
				...makeServiceNode(billingDeclFile, "SharedSvc", 80),
				key: "@maple/unique-shared-svc",
			})
		}),
		consumers: [],
		writes: [],
		provisions: [
			{
				file: callerFile,
				line: 40,
				source: `${callerFile}#Caller`,
				target: `${billingDeclFile}#SharedSvc`,
				via: "Layer.provide",
			},
		],
	})
	expect(
		compareScoreReports(crossMoveBefore, crossMoveAfter, "cross-move.json").regressions.some(
			(r) => r.axis === "anti-gaming" && r.kind === "layer-provision-shift",
		),
	).toBe(true)

	// 6. Hotspot shrinking (945 -> 905 lines) while gaining 8 same-domain deps (penalty 1 -> 2) AND a sibling emits both regression and note.
	const hotFile = "packages/backend/src/services/integrations/HotSvc.ts"
	const risingBefore = scoreReport({
		files: 2,
		graph: Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(hotFile, "HotSvc", 945))
		}),
		consumers: [],
		writes: [],
	})
	const risingAfter = scoreReport({
		files: 10,
		graph: Graph.directed<Service, Access>((draft) => {
			const hot = Graph.addNode(draft, makeServiceNode(hotFile, "HotSvc", 905))
			for (let i = 0; i < 8; i++) {
				const f = `packages/backend/src/services/integrations/Peer${i}.ts`
				const n = Graph.addNode(draft, makeServiceNode(f, `Peer${i}`, 50))
				Graph.addEdge(draft, hot, n, {
					file: hotFile,
					line: 10 + i,
					via: "yield*",
					target: `${f}#Peer${i}`,
				})
			}
		}),
		consumers: [],
		writes: [],
	})
	const risingDiff = compareScoreReports(risingBefore, risingAfter, "rising.json")
	expect(risingDiff.regressions.some((r) => r.kind === "service-hotspot-worsened")).toBe(true)
	expect(
		risingDiff.notes.some(
			(n) => n.axis === "anti-gaming" && n.kind === "same-domain-service-added-on-shrink",
		),
	).toBe(true)
})

test("scoring handles qualified cycle fingerprints, multi-access raw repo-dep recovery, unrounded share thresholds, empty-scan comparison guard, key-first move priority, and moved-hotspot exit siblings", () => {
	// 1. Replacing one node in a cycle with a same-named declaration in another file changes the cycle fingerprint.
	const bFile = "packages/backend/src/services/org/B.ts"
	const makeCycleReport = (aFile: string) => {
		const graph = Graph.directed<Service, Access>((draft) => {
			const a = Graph.addNode(draft, makeServiceNode(aFile, "A", 80))
			const b = Graph.addNode(draft, makeServiceNode(bFile, "B", 80))
			Graph.addEdge(draft, a, b, { file: aFile, line: 10, via: "yield*", target: `${bFile}#B` })
			Graph.addEdge(draft, b, a, { file: bFile, line: 20, via: "yield*", target: `${aFile}#A` })
		})
		return scoreReport({ files: 2, graph, consumers: [], writes: [] })
	}
	const cycle1 = makeCycleReport("packages/backend/src/services/a1/A.ts")
	const cycle2 = makeCycleReport("packages/backend/src/services/a2/A.ts")
	expect(compareScoreReports(cycle1, cycle2, "cycle1.json").verdict).toBe("regressed")

	// 2. Raw `--json` baseline without `targetServiceId` recovers two same-named BillingService targets on the same line.
	const repoFile = "packages/backend/src/services/orders/OrderRepository.ts"
	const bill1 = "packages/backend/src/services/a/BillingService.ts"
	const bill2 = "packages/backend/src/services/b/BillingService.ts"
	const multiDepGraph = Graph.directed<Service, Access>((draft) => {
		const repo = Graph.addNode(draft, makeServiceNode(repoFile, "OrderRepository", 100))
		const b1 = Graph.addNode(draft, makeServiceNode(bill1, "BillingService", 80))
		const b2 = Graph.addNode(draft, makeServiceNode(bill2, "BillingService", 80))
		Graph.addEdge(draft, repo, b1, {
			file: repoFile,
			line: 15,
			via: "yield*",
			target: `${bill1}#BillingService`,
		})
		Graph.addEdge(draft, repo, b2, {
			file: repoFile,
			line: 15,
			via: "yield*",
			target: `${bill2}#BillingService`,
		})
	})
	const multiDepInput = { files: 3, graph: multiDepGraph, consumers: [], writes: [] }
	const liveMultiDep = scoreReport(multiDepInput)
	const rawMultiDep = jsonReport(multiDepInput)
	const legacyMultiDep = parseBaselineReport({
		...rawMultiDep,
		findings: rawMultiDep.findings.map(({ rule, serviceId, file, line, message }) => ({
			rule,
			serviceId,
			file,
			line,
			message,
		})),
	})
	expect(legacyMultiDep.ok).toBe(true)
	if (legacyMultiDep.ok) {
		expect(compareScoreReports(legacyMultiDep.report, liveMultiDep, "raw.json").verdict).toBe("unchanged")
	}

	// 3. Unrounded missing-impl share (599/999 < 0.6 stays high; 600/1000 === 0.6 is low) and provision-only share (399/998 < 0.4 stays high).
	const makeImplShareReport = (missing: number, total: number) => {
		const graph = Graph.directed<Service, Access>((draft) => {
			for (let i = 0; i < total; i++) {
				const f = `packages/backend/src/services/org/S${i}.ts`
				Graph.addNode(draft, makeServiceNode(f, `S${i}`, i < missing ? 0 : 40))
			}
		})
		return scoreReport({ files: total, graph, consumers: [], writes: [] })
	}
	expect(makeImplShareReport(599, 999).coverage.confidence).toBe("high")
	expect(makeImplShareReport(600, 1000).coverage.confidence).toBe("low")

	const makeProvShareReport = (provOnly: number, direct: number) => {
		const provisions: Provision[] = []
		const graph = Graph.directed<Service, Access>((draft) => {
			for (let i = 0; i < direct; i++) {
				const sf = `packages/backend/src/services/org/DSrc${i}.ts`
				const tf = `packages/backend/src/services/org/DTgt${i}.ts`
				const s = Graph.addNode(draft, makeServiceNode(sf, `DSrc${i}`, 40))
				const t = Graph.addNode(draft, makeServiceNode(tf, `DTgt${i}`, 40))
				Graph.addEdge(draft, s, t, { file: sf, line: 10, via: "yield*", target: `${tf}#DTgt${i}` })
			}
			for (let i = 0; i < provOnly; i++) {
				const sf = `packages/backend/src/services/org/PSrc${i}.ts`
				const tf = `packages/backend/src/services/org/PTgt${i}.ts`
				Graph.addNode(draft, makeServiceNode(sf, `PSrc${i}`, 40))
				Graph.addNode(draft, makeServiceNode(tf, `PTgt${i}`, 40))
				provisions.push({
					file: sf,
					line: 20,
					source: `${sf}#PSrc${i}`,
					target: `${tf}#PTgt${i}`,
					via: "Layer.provide",
				})
			}
		})
		return scoreReport({ files: direct + provOnly, graph, consumers: [], writes: [], provisions })
	}
	expect(makeProvShareReport(399, 599).coverage.confidence).toBe("high")
	expect(makeProvShareReport(400, 600).coverage.confidence).toBe("medium")

	// 4. Empty current scan against a non-empty baseline with hard findings never reports `improved`.
	const emptyNow = scoreReport({
		files: 0,
		graph: Graph.directed<Service, Access>(() => {}),
		consumers: [],
		writes: [],
	})
	const emptyCmp = compareScoreReports(cycle1, emptyNow, "cycle1.json")
	expect(emptyCmp.verdict).toBe("regressed")
	expect(emptyCmp.regressions.some((r) => r.axis === "coverage" && r.kind === "empty-scan")).toBe(true)

	// 5. Unique Effect key takes precedence over a conflicting same-domain+name declaration.
	const callerFile = "packages/backend/src/services/integrations/Caller.ts"
	const oldOrgTarget = "packages/backend/src/services/org/Old.ts"
	const newOrgSameName = "packages/backend/src/services/org/New.ts"
	const movedBillingTarget = "packages/backend/src/services/billing/Moved.ts"
	const keyPriorityBefore = scoreReport({
		files: 2,
		graph: Graph.directed<Service, Access>((draft) => {
			const caller = Graph.addNode(draft, makeServiceNode(callerFile, "Caller", 100))
			const oldTgt = Graph.addNode(draft, {
				...makeServiceNode(oldOrgTarget, "Target", 80),
				key: "@maple/original-target",
			})
			Graph.addEdge(draft, caller, oldTgt, {
				file: callerFile,
				line: 15,
				via: "yield*",
				target: `${oldOrgTarget}#Target`,
			})
		}),
		consumers: [],
		writes: [],
	})
	const keyPriorityAfter = scoreReport({
		files: 3,
		graph: Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, makeServiceNode(callerFile, "Caller", 100))
			Graph.addNode(draft, {
				...makeServiceNode(newOrgSameName, "Target", 80),
				key: "@maple/different-target",
			})
			Graph.addNode(draft, {
				...makeServiceNode(movedBillingTarget, "Target", 80),
				key: "@maple/original-target",
			})
		}),
		consumers: [],
		writes: [],
		provisions: [
			{
				file: callerFile,
				line: 40,
				source: `${callerFile}#Caller`,
				target: `${movedBillingTarget}#Target`,
				via: "Layer.provide",
			},
		],
	})
	expect(
		compareScoreReports(keyPriorityBefore, keyPriorityAfter, "key-before.json").regressions.some(
			(r) => r.axis === "anti-gaming" && r.kind === "layer-provision-shift",
		),
	).toBe(true)

	// 6. Hotspot moved across domains (org -> billing under the same key) that exits the watchlist checks billing for new siblings.
	const movedExitBefore = scoreReport({
		files: 2,
		graph: Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, {
				...makeServiceNode("packages/backend/src/services/org/BigHot.ts", "BigHot", 945),
				key: "@maple/big-hot",
			})
		}),
		consumers: [],
		writes: [],
	})
	const movedExitAfter = scoreReport({
		files: 3,
		graph: Graph.directed<Service, Access>((draft) => {
			Graph.addNode(draft, {
				...makeServiceNode("packages/backend/src/services/billing/BigHot.ts", "BigHot", 700),
				key: "@maple/big-hot",
			})
			Graph.addNode(
				draft,
				makeServiceNode(
					"packages/backend/src/services/billing/BillingSibling.ts",
					"BillingSibling",
					120,
				),
			)
		}),
		consumers: [],
		writes: [],
	})
	expect(
		compareScoreReports(movedExitBefore, movedExitAfter, "moved-exit.json").notes.some(
			(n) => n.axis === "anti-gaming" && n.kind === "same-domain-service-added-on-shrink",
		),
	).toBe(true)
})

test("snapshot queries preserve graph evidence without the source tree and reject incomplete reports", () => {
	const fixture = withFixture((write) => {
		write(
			"packages/core/src/status.ts",
			`
			import { Context, Effect, Layer } from "effect"
			export class Database extends Context.Service<Database, {}>()("db") {}
			export class Status extends Context.Service<Status>()("status", {
				make: Effect.gen(function* () {
					yield* Database
					return {}
				})
			}) {
				static layer = Layer.effect(this, this.make).pipe(Layer.provide(Layer.succeed(Database, {})))
			}
			export const handler = Status.use(() => Effect.void)
		`,
		)
	})
	try {
		const path = join(fixture.cwd, "snapshot.json")
		const raw = fixture.run("--json")
		const expected = fixture.query("--focus", "Status")
		expect(expected.edges[0]?.kind).toBe("both")
		expect(expected.consumers).toHaveLength(1)
		writeFileSync(path, raw)
		rmSync(join(fixture.cwd, "tsconfig.effect-audit.json"))
		const snapshot = ["--snapshot", path]
		expect(fixture.query(...snapshot, "--focus", "Status")).toEqual(expected)
		expect(fixture.query(...snapshot, "--graph", "split", "--min-deps", "1").matches).toEqual(
			expected.matches,
		)
		expect(fixture.run(...snapshot, "--tree", "Status")).toContain("Database (yield*")
		const scored = fixture.run(...snapshot, "--score", "--baseline", path, "--json")
		expect(JSON.parse(scored).comparison.verdict).toBe("unchanged")
		expect(() => fixture.run(...snapshot)).toThrow("--snapshot requires")
		writeFileSync(path, scored)
		expect(() => fixture.run(...snapshot, "--score")).toThrow("Invalid snapshot")
		const data: ReturnType<typeof jsonReport> = JSON.parse(raw)
		writeFileSync(
			path,
			JSON.stringify({ ...data, services: data.services.filter((s) => s.name !== "Database") }),
		)
		expect(() => fixture.run(...snapshot, "--graph", "all")).toThrow("Unknown target")
	} finally {
		fixture.cleanup()
	}
}, 90_000)

const longBody = (lines: number) => "\n".repeat(lines - 2)

test("measures large plain factories and optional domain reads, and skips declarative or owned code", () => {
	const fixture = withFixture((write) => {
		write(
			"packages/backend-platform/src/bindings.ts",
			`
			import { Context } from "effect"
			export class RateLimit extends Context.Service<RateLimit, {}>()("rate-limit") {}
			`,
		)
		write(
			"packages/backend-core/src/hooks.ts",
			`
			import { Context } from "effect"
			export class Hooks extends Context.Service<Hooks, {}>()("hooks") {}
			`,
		)
		write(
			"packages/backend-core/src/big.ts",
			`
			import { Effect } from "effect"
			import { HttpApiBuilder } from "effect/http-api"
			import { Hooks } from "./hooks"
			export const makeBig = () => {${longBody(720)}}
			export const program = Effect.gen(function* () {
				yield* Effect.serviceOption(Hooks)${longBody(710)}
			}).pipe(Effect.scoped)
			export function small() {${longBody(699)}}
			export const table = {${longBody(900)}}
			export const RoutesLive = HttpApiBuilder.group({} as never, "x" as never, () => {${longBody(900)}} as never)
			`,
		)
		write(
			"packages/backend-core/src/service.ts",
			`
			import { Context, Effect, Layer } from "effect"
			import { RateLimit } from "../../backend-platform/src/bindings"
			import { makeBig } from "./big"
			import { Hooks } from "./hooks"
			const make = Effect.gen(function* () {
				yield* Effect.serviceOption(RateLimit)
				yield* Effect.serviceOption(Hooks)
				yield* Hooks
				return makeBig()${longBody(800)}
			})
			export class Big extends Context.Service<Big, {}>()("big") {}
			export const layer = Layer.effect(Big, make)
			`,
		)
		write("packages/backend-core/src/big.test.ts", `export const makeTest = () => {${longBody(900)}}`)
		write("packages/backend-testing/src/fake.ts", `export const makeFake = () => {${longBody(900)}}`)
		write("packages/ui/src/view.ts", `export const makeView = () => {${longBody(900)}}`)
	})
	try {
		const path = join(fixture.cwd, "report.json")
		const report: ReturnType<typeof jsonReport> = JSON.parse(fixture.run("--json"))
		writeFileSync(path, JSON.stringify(report))
		expect(report.factories.map(({ name, usedBy }) => [name, usedBy])).toEqual([
			["makeBig", ["packages/backend-core/src/service.ts#Big"]],
			["program", []],
		])
		const reads = optionalDomainReads([
			...report.consumers,
			...report.services.flatMap((s) => s.accesses),
		])
		expect(reads.map(({ service, file }) => [service, file])).toEqual([
			["Hooks", "packages/backend-core/src/big.ts"],
			["Hooks", "packages/backend-core/src/service.ts"],
		])
		expect(() => fixture.run("--snapshot", path, "--score", "--check")).toThrow(
			/new large factory: makeBig/,
		)
		const text = fixture.run("--snapshot", path, "--score")
		expect(text).toContain(
			"Scope: the score covers Effect service factories and Postgres table writes only",
		)
		expect(text).toContain("new large factory: makeBig")
		expect(text).toContain(
			"optional read of a domain service: Hooks from packages/backend-core, 2 sites (0 reviewed)",
		)
		expect(text).not.toContain("stop refactoring")
	} finally {
		fixture.cleanup()
	}
}, 60_000)

test("the coverage ratchet fails new or grown offenders and only reports improved ones", () => {
	const factory = (name: string, lines: number, file = "packages/backend-core/src/a.ts"): Factory => ({
		id: `${file}#${name}`,
		name,
		file,
		line: 1,
		lines,
		usedBy: [],
	})
	const read = (service: string, file: string, line = 1): Access => ({
		target: `packages/backend-core/src/${service}.ts#${service}`,
		via: "serviceOption",
		file,
		line,
	})
	const from = "packages/backend-errors"
	const baseline: CoverageBaseline = {
		factories: [{ id: "packages/backend-core/src/a.ts#makeKnown", lines: 900, reason: "" }],
		reviewedOptionalReads: [{ service: "Safe", from, reads: 1, reason: "" }],
		optionalReads: [{ service: "Hook", from, reads: 2, reason: "" }],
	}
	const known = {
		factories: [factory("makeKnown", 900)],
		accesses: [
			read("Safe", `${from}/src/a.ts`),
			read("Hook", `${from}/src/a.ts`),
			read("Hook", `${from}/src/b.ts`),
		],
	}
	const same = reviewCoverage(known, baseline)
	expect(same.failures).toEqual([])
	expect(same.improvements).toEqual([])
	expect(same.offenders).toHaveLength(2)

	const failures = (input: Partial<typeof known>) =>
		reviewCoverage({ ...known, ...input }, baseline).failures
	expect(failures({ factories: [factory("makeKnown", 925)] })).toEqual([])
	expect(failures({ factories: [factory("makeKnown", 926)] })[0]).toContain("grew from 900 lines")
	expect(
		failures({ factories: [factory("makeKnown", 900, "packages/backend-core/src/moved.ts")] }),
	).toEqual([])
	expect(failures({ factories: [...known.factories, factory("makeNew", 700)] })[0]).toContain(
		"new large factory: makeNew",
	)
	// A second factory with a baseline name is new, wherever it lives.
	expect(
		failures({ factories: [...known.factories, factory("makeKnown", 900, "apps/ai/src/b.ts")] }),
	).toHaveLength(1)
	expect(failures({ accesses: [...known.accesses, read("Hook", `${from}/src/c.ts`)] })[0]).toContain(
		"Hook from",
	)
	expect(failures({ accesses: [...known.accesses, read("Safe", "apps/api/src/a.ts")] })[0]).toContain(
		"Safe from apps/api",
	)
	// One site reported for two owners is one read.
	expect(failures({ accesses: [...known.accesses, ...known.accesses] })).toEqual([])

	const gone = reviewCoverage({ factories: [], accesses: [] }, baseline)
	expect(gone.failures).toEqual([])
	expect(gone.offenders).toEqual([])
	expect(gone.improvements).toHaveLength(3)
	expect(
		reviewCoverage({ factories: [factory("makeKnown", 800)], accesses: [] }, baseline).improvements[0],
	).toContain("down from 900 to 800")
	const old = reviewCoverage({ accesses: [] }, baseline)
	expect(old.factoriesScanned).toBe(false)
	expect(old.failures).toEqual([expect.stringContaining("large factories were not checked")])
})

test("optional reads of platform bindings, cluster wakes and libraries are not domain reads", () => {
	const access = (target: string, via = "serviceOption"): Access => ({
		target,
		via,
		file: "apps/api/src/a.ts",
		line: 1,
	})
	expect(
		optionalDomainReads([
			access("packages/backend-platform/src/platform/bindings.ts#ApiV2RateLimit"),
			access("packages/backend-platform/src/platform/cluster-wake.ts#AlertingClusterWake"),
			access("packages/infra/src/workers.ts#SandboxWorker"),
			access("packages/backend-core/src/a.ts#Required", "yield*"),
		]),
	).toEqual([])
	expect(
		optionalDomainReads([
			access("packages/backend-core/src/a.ts#Domain", "getOption"),
			access("apps/api/src/services/roles/RolesService.ts#RolesService"),
		]).map(({ service }) => service),
	).toEqual(["Domain", "RolesService"])
})

test("offenders outside the score turn stop into review without changing the scores", () => {
	const stop = scoreReport({
		files: 1,
		graph: Graph.directed<Service, Access>(),
		consumers: [],
		writes: [],
	})
	const report: ScoreReport = { ...stop, action: "stop", headline: "stop refactoring." }
	const clean = reviewCoverage(
		{ factories: [], accesses: [] },
		{ factories: [], reviewedOptionalReads: [], optionalReads: [] },
	)
	expect(withCoverage(report, clean).action).toBe("stop")
	const unchecked = reviewCoverage(
		{ accesses: [] },
		{ factories: [], reviewedOptionalReads: [], optionalReads: [] },
	)
	expect(withCoverage(report, unchecked).action).toBe("review")
	const open = withCoverage(report, { ...clean, offenders: ["large factory: makeKnown"] })
	expect(open.action).toBe("review")
	expect(open.scores).toEqual(report.scores)
	expect(open.stoppingRule.canAutoStop).toBe(false)
	expect(formatScoreReport(open)).not.toContain("stop refactoring")
	expect(withCoverage({ ...report, action: "continue" }, { ...clean, offenders: ["x"] }).action).toBe(
		"continue",
	)
})
