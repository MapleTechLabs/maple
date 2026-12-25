import { executeSql } from "@maple/backend-testing/test-pglite"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { type Effect, Schema, Array as Arr, String as Str } from "effect"
import {
	InspectSecurityAuditRunOutput,
	InspectSecurityFindingOutput,
	ListSecurityAuditRunsOutput,
	ListSecurityFindingsOutput,
} from "@maple/mcp-outputs"
import { OrgId, RoleName } from "@maple/primitives"
import { ENABLED_ORGANIZATION_FEATURE_FLAGS } from "@maple/domain/organization-feature-flags"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"
import { SecurityAuditRunReader } from "@maple/backend-security/security-audit/SecurityAuditRunReader"
import type { McpToolResult } from "../types"
import { type FixtureRule, installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import {
	integrationFixtureRules,
	seedCommitWorld,
	seedIntegrationWorld,
} from "../../__evals__/integration-world"
import {
	SECURITY_WORLD,
	securityCatalogFetch,
	securityFixtureRules,
	seedSecurityWorld,
} from "../../__evals__/security-world"
import { SecurityFindingsService } from "@maple/backend-security/security/SecurityFindingsService"
import type { SecurityFindingsListRequest } from "@maple/domain/http"

const realFetch = globalThis.fetch
// Held, so a case can make one query fail: the fake warehouse reads this array on every call.
const rules: Array<FixtureRule> = [...securityFixtureRules(), ...integrationFixtureRules()]
let member: EvalRuntime
let admin: EvalRuntime
beforeAll(async () => {
	globalThis.fetch = securityCatalogFetch
	installFakeWarehouse(rules, undefined, "empty")
	member = makeEvalRuntime()
	await seedIntegrationWorld(member)
	await seedCommitWorld(member)
	await seedSecurityWorld(member)
	admin = {
		...member,
		tenant: {
			...member.tenant,
			roles: [Schema.decodeSync(RoleName)("org:admin")],
			permissions: Policy.grantsOf(["org:admin"]),
		},
	}
})
afterAll(async () => {
	globalThis.fetch = realFetch
	restoreWarehouse()
	await member.dispose()
})

const list = async (rt: EvalRuntime, params: Record<string, unknown>) => {
	const result: McpToolResult = await runToolDirect(rt, "list_security_findings", params)
	return {
		output: Schema.decodeUnknownSync(ListSecurityFindingsOutput)(result.structuredContent),
		text: markdown(result),
	}
}
const inspect = async (id: string, repository?: string) => {
	const result: McpToolResult = await runToolDirect(admin, "inspect_security_finding", { id, repository })
	return {
		output: Schema.decodeUnknownSync(InspectSecurityFindingOutput)(result.structuredContent),
		text: markdown(result),
	}
}

describe("list_security_findings", () => {
	it("ranks every area's worst findings together in one call", async () => {
		{
			const { output } = await list(admin, {})
			expect(Arr.map(output.areas, (area) => [area.area, area.state])).toEqual([
				["code", "findings"],
				["dependencies", "findings"],
				["exposure", "findings"],
				["runtimes", "findings"],
			])
			const critical = Arr.map(
				Arr.filter(output.findings, (row) => row.severity === "critical"),
				(row) => row.id,
			)
			expect(critical).toEqual(
				expect.arrayContaining([
					SECURITY_WORLD.criticalFingerprint,
					"a1000000000000000000000000000001",
					"legacy-admin:/.env",
					"nodejs@22.4.0",
				]),
			)
			expect(Arr.map(output.findings, (row) => SEVERITY_ORDER.indexOf(row.severity))).toEqual(
				Arr.map(output.findings, (row) => SEVERITY_ORDER.indexOf(row.severity)).toSorted(
					(a, b) => a - b,
				),
			)
		}
		{
			// does not call a repository that was never scanned clear
			const { output, text } = await list(admin, {
				area: "dependencies",
				repository: "acme/api",
				status: "all",
			})
			expect(output.areas[0]).toMatchObject({ area: "dependencies", state: "not_scanned", matched: 0 })
			expect(text).toContain("acme/api has never had a dependency scan")
			const shop = await list(admin, { area: "dependencies", repository: "acme/shop" })
			expect(shop.output.areas[0]?.state).toBe("findings")
		}
		{
			// says a repository outside the audit is not set up rather than clear
			const { output } = await list(admin, { area: "code", repository: "acme/unknown" })
			expect(output.areas[0]).toMatchObject({ area: "code", state: "not_connected" })
		}
		{
			// lists each repository's latest audit run and dependency scan in the overview
			const { output } = await list(admin, {})
			expect(output.repositories).toEqual([
				expect.objectContaining({
					repository: "acme/shop",
					audit: expect.objectContaining({ lastRunId: "run-shop-1", lastRunStatus: "complete" }),
					dependencyScan: expect.objectContaining({ status: "completed" }),
				}),
				expect.objectContaining({
					repository: "acme/api",
					audit: expect.objectContaining({
						lastRunId: "run-api-1",
						lastRunStopReason: "org_spend_limit_reached",
					}),
					dependencyScan: expect.objectContaining({ status: null }),
				}),
			])
		}
		{
			// refuses members every Security Center read, as the dashboard does
			const overview = await runToolDirect(member, "list_security_findings", {})
			const finding = await runToolDirect(member, "inspect_security_finding", { id: "CVE-2024-0001" })
			expect([overview.isError, finding.isError]).toEqual([true, true])
			expect(markdown(overview)).toContain(Policy.denialFor("security:manage").message)
		}
		{
			// does not report a catch-all service's answered probes as exposures
			const { output } = await list(admin, { area: "exposure" })
			expect(Arr.map(output.findings, (row) => row.id)).toEqual([
				"legacy-admin:/.env",
				"billing:/actuator/env",
			])
			expect(Arr.join(output.notes, "\n")).toContain(SECURITY_WORLD.catchAllService)
			expect(output.exposure?.sources[0]).toMatchObject({ address: "185.220.101.4", scanner: "nuclei" })
		}
		{
			// does not place a dev dependency in production
			const { output } = await list(admin, { area: "dependencies" })
			const vitest = output.findings.find((row) => Str.startsWith("vitest")(row.title))
			const next = output.findings.find((row) => Str.startsWith("next")(row.title))
			expect(vitest?.services).toEqual([])
			expect(next?.services).toEqual([{ service: "checkout", environment: "production" }])
		}
	})

	it("narrows code findings to a service through the repository it runs", async () => {
		{
			const { output } = await list(admin, { service: "checkout" })
			const areas = new Set(Arr.map(output.findings, (row) => row.area))
			expect(areas).toEqual(new Set(["code", "dependencies", "runtimes"]))
			expect(Arr.some(output.findings, (row) => row.id === SECURITY_WORLD.criticalFingerprint)).toBe(
				true,
			)
		}
		{
			// shows triaged findings and why only when asked for them
			const open = await list(admin, { area: "code" })
			expect(Arr.some(open.output.findings, (row) => row.status === "dismissed")).toBe(false)
			const all = await list(admin, { area: "code", status: "all" })
			const dismissed = all.output.findings.find((row) => row.status === "dismissed")
			expect(dismissed?.detail).toContain("single-use at the payment provider")
		}
		{
			// skips the per-service areas under a repository filter
			const { output } = await list(admin, { repository: "acme/api" })
			expect(Arr.map(output.areas, (area) => area.area)).toEqual(["code", "dependencies"])
			expect(output.areas.find((area) => area.area === "dependencies")?.summary).toContain(
				"never scanned: acme/api",
			)
		}
		{
			// matches a repository by its whole name, not a prefix
			const { output } = await list(admin, { repository: "acme/sho" })
			expect(output.findings).toEqual([])
		}
		{
			// pages past the first findings and keeps the filters in the next call
			const first = await list(admin, { status: "all", limit: 3 })
			const second = await list(admin, { status: "all", limit: 3, offset: 3 })
			expect(second.output.findings[0]?.id).not.toBe(first.output.findings[0]?.id)
			expect(first.text).toContain("offset=3")
			expect(first.text).toContain('status="all"')
		}
		{
			// says when an offset is past the last match
			const { output, text } = await list(admin, { offset: 500 })
			expect(output.findings).toEqual([])
			expect(text).toContain("is past the last of the")
		}
		{
			// drills into an area over the window the overview read
			const { output, text } = await list(admin, {})
			expect(text).toContain(`area="exposure" start_time="${output.window.startTime}"`)
		}
	})

	it("says when a target's latest audit stopped early", async () => {
		const { output } = await list(admin, { area: "code" })
		expect(output.areas[0]?.summary).toContain(
			"acme/api@main's latest run is incomplete (org_spend_limit_reached)",
		)
	})
})

describe("inspect_security_finding", () => {
	it("answers whether a package CVE affects production, and what was not checked", async () => {
		{
			const { output, text } = await inspect(SECURITY_WORLD.criticalCve)
			expect(output.matches).toMatchObject([
				{
					area: "dependencies",
					packageName: "next",
					fixedIn: "14.2.25",
					services: [{ service: "checkout" }],
				},
			])
			expect(output.coverage[0]).toBe(
				"Verdict: affected: checkout (production); unknown for acme/api (never scanned).",
			)
			// A package advisory says nothing about runtimes.
			expect(text).not.toContain("Runtimes:")
		}
		{
			// finds every runtime version a CVE affects and names the services checked clean
			const { output } = await inspect(SECURITY_WORLD.nodeCve)
			const versions = Arr.flatMap(output.matches, (m) =>
				m.area === "runtimes" ? [[m.version, m.fixedIn]] : [],
			)
			expect(versions).toEqual(
				expect.arrayContaining([
					["18.19.0", "18.20.6"],
					["22.4.0", "22.12.0"],
				]),
			)
			const runtimes = output.coverage.find((line) => Str.startsWith("Runtimes:")(line))
			expect(runtimes).toContain("legacy-admin")
			expect(runtimes).toContain("not checkable: cart")
		}
		{
			// does not call a fixed package that no service runs an exposure
			const { output } = await inspect(SECURITY_WORLD.fixedCve)
			expect(output.coverage[0]).toBe(
				"Verdict: not affected now; lodash in acme/shop is fixed; unknown for acme/api (never scanned).",
			)
		}
		{
			// reads a runtime version the list names for its posture alone
			const { output } = await inspect("python@3.8.18")
			expect(output.matches).toMatchObject([
				{
					area: "runtimes",
					advisoryId: null,
					posture: "end_of_life",
					services: [{ service: "legacy-admin" }],
				},
			])
		}
		{
			// reads a supported runtime version as fine, with no upgrade
			const { output, text } = await inspect("python@3.12.7")
			expect(output.matches).toMatchObject([
				{ area: "runtimes", posture: "supported", severity: "informational", fixedIn: null },
			])
			expect(text).not.toContain("Upgrade to")
		}
		{
			// reads a dependency finding by id
			const { output } = await inspect("a1000000000000000000000000000002")
			expect(output.matches).toMatchObject([
				{ area: "dependencies", packageName: "axios", services: [{ service: "checkout" }] },
			])
		}
	})

	it("answers an advisory for the repository asked about alone", async () => {
		// acme/api was never scanned: that does not blur the answer for acme/shop.
		const shop = await inspect(SECURITY_WORLD.criticalCve, "ACME/shop")
		expect(shop.output.coverage[0]).toBe("Verdict: affected: checkout (production).")
		expect(shop.output.coverage).toContain(
			"Only ACME/shop was searched for dependencies; leave repository out to search every repository.",
		)

		const unknown = await inspect(SECURITY_WORLD.criticalCve, "acme/unknown")
		expect(unknown.output.coverage[0]).toBe(
			"Verdict: not found in what Maple could read; unknown for acme/unknown (not a connected repository).",
		)
		expect(unknown.output.coverage).toContain(
			"Only connected repositories can be searched for dependencies, and acme/unknown is not one; leave repository out to search every repository.",
		)
		expect(unknown.output.coverage.join("\n")).not.toContain("checked the latest lockfile scan")
		expect(unknown.text).not.toContain("no match means none of your scanned lockfiles")
	})

	it("says production is unknown when its telemetry cannot be read", async () => {
		// A fresh runtime: the running-commits read is cached per runtime, and this one must fail.
		const isolated = makeEvalRuntime()
		await seedIntegrationWorld(isolated)
		await seedCommitWorld(isolated)
		await seedSecurityWorld(isolated)
		rules.unshift({
			match: (sql) =>
				Str.includes(" AS commitSha")(sql) &&
				Str.includes(" AS spanCount")(sql) &&
				!Str.includes("lastSeen")(sql),
			failure: { message: "warehouse unavailable", type: "UNKNOWN" },
		})
		try {
			const tenant = {
				...isolated.tenant,
				roles: admin.tenant.roles,
				permissions: admin.tenant.permissions,
			}
			const result: McpToolResult = await runToolDirect(
				{ ...isolated, tenant },
				"inspect_security_finding",
				{
					id: SECURITY_WORLD.criticalCve,
				},
			)
			const output = Schema.decodeUnknownSync(InspectSecurityFindingOutput)(result.structuredContent)
			expect(output.coverage[0]).toContain(
				"unknown for which production services run it (could not be read)",
			)
			expect(output.coverage[0]).not.toContain("no production service is known to run it")
			// The lookup by id reads production on its own path.
			const byId: McpToolResult = await runToolDirect(
				{ ...isolated, tenant },
				"inspect_security_finding",
				{
					id: "a1000000000000000000000000000001",
				},
			)
			expect(
				Schema.decodeUnknownSync(InspectSecurityFindingOutput)(byId.structuredContent).notSearched,
			).toEqual([
				"production: telemetry could not be read, so which services run these packages is unknown",
			])
		} finally {
			rules.shift()
			await isolated.dispose()
		}
	})

	it("does not call a service clean while its running commit has no scan", async () => {
		const isolated = makeEvalRuntime()
		await seedIntegrationWorld(isolated)
		await seedCommitWorld(isolated)
		await seedSecurityWorld(isolated)
		// The branch scan stays; the running commit no longer has one, as after retention.
		await executeSql(
			isolated.testDb,
			"UPDATE dependency_scans SET commit_sha = repeat('0', 40) WHERE default_branch_head",
		)
		try {
			const tenant = {
				...isolated.tenant,
				roles: admin.tenant.roles,
				permissions: admin.tenant.permissions,
			}
			const result: McpToolResult = await runToolDirect(
				{ ...isolated, tenant },
				"inspect_security_finding",
				{ id: SECURITY_WORLD.fixedCve },
			)
			const output = Schema.decodeUnknownSync(InspectSecurityFindingOutput)(result.structuredContent)
			expect(output.coverage[0]).toContain("Verdict: not affected in what Maple could check")
			expect(output.coverage[0]).toContain(
				"checkout (production) (the running commit has no completed scan)",
			)
		} finally {
			await isolated.dispose()
		}
	})

	it("finds a settled dependency finding behind more open ones than one read returns", async () => {
		const isolated = makeEvalRuntime()
		await seedIntegrationWorld(isolated)
		await seedCommitWorld(isolated)
		await seedSecurityWorld(isolated)
		// 600 worse open findings, past the 500 a read returns.
		await executeSql(
			isolated.testDb,
			`INSERT INTO dependency_findings (id, org_id, repository_id, lockfile_path, ecosystem, package_name, advisory_id,
				aliases, severity, summary, versions, fixed_in, relation, status, first_seen_scan_id, last_seen_scan_id,
				first_seen_sha, last_seen_sha, created_at, updated_at)
			 SELECT 'b' || lpad(n::text, 31, '0'), org_id, repository_id, lockfile_path, ecosystem, 'open-' || n,
				'GHSA-open-' || n, '[]'::jsonb, 'critical', summary, versions, fixed_in, relation, 'open',
				first_seen_scan_id, last_seen_scan_id, first_seen_sha, last_seen_sha, created_at, updated_at
			 FROM dependency_findings, generate_series(1, 600) AS n
			 WHERE id = 'a1000000000000000000000000000005'`,
		)
		try {
			const tenant = {
				...isolated.tenant,
				roles: admin.tenant.roles,
				permissions: admin.tenant.permissions,
			}
			const inspected: McpToolResult = await runToolDirect(
				{ ...isolated, tenant },
				"inspect_security_finding",
				{ id: SECURITY_WORLD.fixedCve },
			)
			expect(
				Schema.decodeUnknownSync(InspectSecurityFindingOutput)(inspected.structuredContent).matches,
			).toMatchObject([{ area: "dependencies", packageName: "lodash", status: "fixed" }])

			const listed: McpToolResult = await runToolDirect(
				{ ...isolated, tenant },
				"list_security_findings",
				{ area: "dependencies", status: "fixed" },
			)
			expect(markdown(listed)).toContain("lodash")

			const service = <A, E>(
				read: (service: SecurityFindingsService["Service"]) => Effect.Effect<A, E>,
			) => isolated.runtime.runPromise(SecurityFindingsService.use(read))
			const fixed = await service((security) =>
				security.list(tenant, { sources: ["dependencies"], status: "fixed" }),
			)
			expect(Arr.map(fixed.findings, (row) => row.status)).toEqual(["fixed"])
			const findingKey = fixed.findings[0]?.findingKey ?? ""
			const found = await service((security) =>
				security.findingOf(tenant, { source: "dependencies", findingKey }),
			)
			expect(found.findingKey).toBe(findingKey)
		} finally {
			await isolated.dispose()
		}
	})

	it("does not answer clean when no repository is connected", async () => {
		const empty = makeEvalRuntime()
		try {
			const tenant = {
				...empty.tenant,
				roles: admin.tenant.roles,
				permissions: admin.tenant.permissions,
			}
			const result: McpToolResult = await runToolDirect(
				{ ...empty, tenant },
				"inspect_security_finding",
				{
					id: "CVE-1999-0001",
				},
			)
			const output = Schema.decodeUnknownSync(InspectSecurityFindingOutput)(result.structuredContent)
			expect(output.coverage[0]).toBe(
				"Verdict: not found in what Maple could read; unknown for dependencies (no repository is connected).",
			)
			expect(markdown(result)).not.toContain("no match means none of your scanned lockfiles")
		} finally {
			await empty.dispose()
		}
	})

	it("reads a code finding's trace, exploit and fix", async () => {
		{
			const { output } = await inspect(SECURITY_WORLD.criticalFingerprint)
			const [finding] = output.matches
			expect(finding).toMatchObject({
				area: "code",
				verdict: "confirmed",
				severity: "critical",
				repository: "acme/shop",
			})
			expect(finding?.area === "code" ? finding.remediation?.strategy : undefined).toContain("orgId")
			expect(finding?.area === "code" ? finding.services : undefined).toEqual([
				{ service: "checkout", environment: "production" },
			])
		}
		{
			// reads an answered probe with every probe its service got
			const { output } = await inspect("legacy-admin:/.env")
			const [probe] = output.matches
			expect(probe).toMatchObject({
				area: "exposure",
				httpStatus: 200,
				catchAll: false,
				severity: "critical",
			})
			expect(probe?.area === "exposure" ? Arr.map(probe.probes, (p) => p.signature) : []).toEqual([
				"/.env",
				"/.git/",
				"/phpmyadmin",
			])
		}
		{
			// says nothing matched rather than guessing
			const { output, text } = await inspect("CVE-1999-0001")
			expect(output.matches).toEqual([])
			expect(text).toContain("No security finding matches")
		}
	})
})

describe("security audit run access", () => {
	it("exposes run queries without the audit store's writes", async () => {
		const reader = await admin.runtime.runPromise(SecurityAuditRunReader)
		const queries = reader.forOrg(admin.tenant.orgId)
		expect(queries).not.toHaveProperty("startRun")
		expect(queries).not.toHaveProperty("saveSettings")
		expect(queries).not.toHaveProperty("setFindingStatus")

		// keeps both tools scoped to the caller's organization
		const other = {
			...admin,
			tenant: { ...admin.tenant, orgId: Schema.decodeSync(OrgId)("org_other") },
		}
		const list = await runToolDirect(other, "list_security_audit_runs", {})
		const output = Schema.decodeUnknownSync(ListSecurityAuditRunsOutput)(list.structuredContent)
		expect(output.runs).toEqual([])
		expect(output.targets).toEqual([])
		expect(output.spend.spentUsd).toBe(0)
		const inspect = await runToolDirect(other, "inspect_security_audit_run", { run_id: "run-shop-1" })
		expect(markdown(inspect)).toContain("No audit run run-shop-1 in this organization")
	})

	it("refuses both tools for an admin outside the audit rollout", async ({ onTestFinished }) => {
		const runtime = makeEvalRuntime(
			OrganizationFeatureFlagsService.fixed({
				...ENABLED_ORGANIZATION_FEATURE_FLAGS,
				securityAudit: false,
			}),
		)
		onTestFinished(runtime.dispose)
		const disabled = { ...runtime, tenant: admin.tenant }
		const list = await runToolDirect(disabled, "list_security_audit_runs", {})
		const inspect = await runToolDirect(disabled, "inspect_security_audit_run", { run_id: "run-shop-1" })
		for (const result of [list, inspect]) {
			expect(result.isError).toBe(true)
			expect(markdown(result)).toContain("The code security audit is not enabled")
		}
	})
})

describe("list_security_audit_runs", () => {
	const runs = async (rt: EvalRuntime, params: Record<string, unknown>) => {
		const result: McpToolResult = await runToolDirect(rt, "list_security_audit_runs", params)
		return {
			output: Schema.decodeUnknownSync(ListSecurityAuditRunsOutput)(result.structuredContent),
			text: markdown(result),
		}
	}

	it("lists runs newest first with why one stopped and the month's spend against the limit", async () => {
		{
			const { output, text } = await runs(admin, {})
			expect(Arr.map(output.runs, (run) => run.runId)).toEqual([
				"run-shop-1",
				"run-api-1",
				"run-shop-0",
			])
			expect(output.runs[1]).toMatchObject({
				repository: "acme/api",
				status: "incomplete",
				stopReason: "org_spend_limit_reached",
				durationMinutes: 120,
			})
			expect(output.runs[0]?.findings).toMatchObject({ critical: 2, rejected: 1 })
			expect(output.spend.monthlyLimitUsd).toBe(25)
			expect(output.spend.spentUsd).toBeGreaterThanOrEqual(25)
			expect(text).toContain("reached its monthly audit spend limit")
		}
		{
			// says when older runs are left out, and nothing when none are
			const cut = await runs(admin, { limit: 2 })
			expect(cut.output.runs).toHaveLength(2)
			expect(cut.text).toContain("Showing 2 runs, newest first.")
			expect((await runs(admin, { limit: 3 })).output.hasMore).toBeUndefined()
		}
		{
			// narrows to one repository
			const { output } = await runs(admin, { repository: "ACME/shop" })
			expect(Arr.map(output.runs, (run) => run.runId)).toEqual(["run-shop-1", "run-shop-0"])
		}
		{
			// refuses members
			const result = await runToolDirect(member, "list_security_audit_runs", {})
			expect(result.isError).toBe(true)
		}
		{
			// names a repository that is not set up
			const { output } = await runs(admin, { repository: "acme/unknown" })
			expect(output.runs).toEqual([])
			expect(Arr.join(output.notes, "\n")).toContain("acme/unknown is not set up")
		}
	})
})

describe("inspect_security_audit_run", () => {
	const inspectRun = async (rt: EvalRuntime, params: Record<string, unknown>) => {
		const result: McpToolResult = await runToolDirect(rt, "inspect_security_audit_run", params)
		return result
	}
	const decode = (result: McpToolResult) =>
		Schema.decodeUnknownSync(InspectSecurityAuditRunOutput)(result.structuredContent)

	it("shows what a stopped run left unsettled, first, with its log", async () => {
		{
			const output = decode(await inspectRun(admin, { repository: "acme/api" }))
			expect(output.run.runId).toBe("run-api-1")
			expect(Arr.map(output.coverage.units, (unit) => unit.status)).toEqual([
				"blocked",
				"deferred",
				"planned",
				"covered",
				"covered",
			])
			expect(output.coverage.units[0]?.unresolved).toContain("generated at build time")
			expect(Arr.join(output.notes, "\n")).toContain("3 of 5 coverage units not settled")
			expect(Arr.map(output.events, (event) => event.kind)).toEqual([
				"Phase",
				"Phase",
				"Agent",
				"Agent",
				"Note",
			])
		}
		{
			// lists rejected claims with the verifier's reason
			const output = decode(await inspectRun(admin, { run_id: "run-shop-1" }))
			expect(output.findings[0]?.severity).toBe("critical")
			expect(output.findings.find((f) => f.fingerprint === "checkout/webhook-ssrf")).toMatchObject({
				verdict: "rejected",
				rejectedBecause: "callbackUrl is read from server config, never from the request.",
			})
		}

		// refuses members, an unknown run and a call with no run
		expect((await inspectRun(member, { run_id: "run-shop-1" })).isError).toBe(true)
		expect(markdown(await inspectRun(admin, { run_id: "run-nope" }))).toContain("No audit run run-nope")
		expect((await inspectRun(admin, {})).isError).toBe(true)
	})
})

describe("SecurityFindingsService.list", () => {
	const listAll = (request: SecurityFindingsListRequest) =>
		admin.runtime.runPromise(
			SecurityFindingsService.use((service) => service.list(admin.tenant, request)),
		)

	it("ranks every source on one scale, worst first, then the findings running in production", async () => {
		const read = await listAll({ limit: 200 })
		const ranks = Arr.map(read.findings, (row) => SEVERITY_ORDER.indexOf(row.severity))
		expect(ranks).toEqual(ranks.toSorted((a, b) => a - b))
		expect(new Set(Arr.map(read.findings, (row) => row.source))).toEqual(
			new Set(["code", "dependencies", "exposure", "runtimes"]),
		)
		// Among the critical ones, a finding no production service runs comes after those that do.
		const critical = Arr.filter(read.findings, (row) => row.severity === "critical")
		const reach = Arr.map(critical, (row) => row.services.length)
		expect(reach).toEqual(reach.toSorted((a, b) => b - a))
		expect(read.total).toBe(read.findings.length)
		expect(Arr.map(read.sources, (source) => [source.source, source.state])).toEqual([
			["code", "findings"],
			["dependencies", "findings"],
			["exposure", "findings"],
			["runtimes", "findings"],
			["cloud", "not_connected"],
			["devices", "not_connected"],
		])

		// gives each finding a key unique in its source that a second read returns again
		const first = await listAll({ limit: 200 })
		const second = await listAll({ limit: 200 })
		const keys = Arr.map(first.findings, (row) => `${row.source} ${row.findingKey}`)
		expect(new Set(keys).size).toBe(keys.length)
		expect(Arr.map(second.findings, (row) => `${row.source} ${row.findingKey}`)).toEqual(keys)
		const code = first.findings.find((row) => row.link._tag === "code")
		expect(code?.findingKey).toContain(SECURITY_WORLD.criticalFingerprint)
		expect(code?.firstSeenAt).toEqual(expect.any(Number))
		expect(first.findings.find((row) => row.source === "dependencies")?.firstSeenAt).toEqual(
			expect.any(Number),
		)
		expect(first.findings.find((row) => row.source === "exposure")?.firstSeenAt).toBeNull()

		// filters by source, severity, status and search, and pages the ranked list
		const all = await listAll({ limit: 200 })
		const dependencies = await listAll({ sources: ["dependencies"], severity: "high", limit: 200 })
		expect(Arr.map(dependencies.sources, (source) => source.source)).toEqual(["dependencies"])
		expect(
			Arr.every(
				dependencies.findings,
				(row) => row.source === "dependencies" && SEVERITY_ORDER.indexOf(row.severity) <= 1,
			),
		).toBe(true)
		const searched = await listAll({ search: "LEGACY-ADMIN" })
		expect(Arr.map(searched.findings, (row) => [row.source, row.findingKey])).toEqual([
			["exposure", "legacy-admin:admin.acme.dev/.env"],
			["runtimes", "legacy-admin:production:cpython:3.8.18"],
		])
		const fixed = await listAll({ status: "fixed", limit: 200 })
		expect(Arr.every(fixed.findings, (row) => row.status === "fixed")).toBe(true)
		const page = await listAll({ limit: 2, offset: 1 })
		expect(Arr.map(page.findings, (row) => row.findingKey)).toEqual(
			Arr.map(all.findings.slice(1, 3), (row) => row.findingKey),
		)
		expect(page.nextOffset).toBe(3)
	})
})

const SEVERITY_ORDER = ["critical", "high", "medium", "low", "informational", "unknown"]
