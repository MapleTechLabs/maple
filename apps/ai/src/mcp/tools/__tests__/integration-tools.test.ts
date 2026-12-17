import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as Policy from "@maple/domain/policy"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr, String as Str } from "effect"
import { OrgId, ScrapeTargetProbeResponse, UserId } from "@maple/domain/http"
import { Env } from "@maple/backend/platform/Env"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { createTestDb } from "@maple/backend/testing/test-pglite"
import { ScrapeTargetsService } from "@maple/backend/services/integrations/ScrapeTargetsService"
import { ScrapeTargetRuntimeService } from "@maple/backend/services/integrations/ScrapeTargetRuntimeService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import { unimplementedMcpToolServices } from "../../../../test/mcp/unimplemented-tool-services"
import {
	CiRunsOutput,
	CompareCommitsOutput,
	ListIntegrationsOutput,
	ListSourcesOutput,
	ScrapeTargetMutationOutput,
} from "@maple/domain/mcp-outputs"
import { RoleName } from "@maple/primitives"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"
import {
	CI_WORLD,
	INTEGRATION_WORLD,
	integrationFixtureRules,
	seedCommitWorld,
	seedIntegrationWorld,
} from "../../__evals__/integration-world"
import { providerFixtureRules } from "../../__evals__/provider-world"

let member: EvalRuntime
let admin: EvalRuntime
beforeAll(async () => {
	installFakeWarehouse([...integrationFixtureRules(), ...providerFixtureRules()], undefined, "empty")
	member = makeEvalRuntime()
	await seedIntegrationWorld(member)
	await seedCommitWorld(member)
	// Same database, an org admin calling.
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
	restoreWarehouse()
	await member.dispose()
})

const decode = <S extends Schema.Codec<unknown, unknown>>(schema: S, result: McpToolResult) =>
	Schema.decodeSync(schema)(result.structuredContent)

describe("list_integrations", () => {
	it("names every broken resource in one call, with unhealthy of total per provider", async () => {
		const result = await runToolDirect(member, "list_integrations", {})
		const output = decode(ListIntegrationsOutput, result)
		const byProvider = new Map(Arr.map(output.integrations, (i) => [i.provider, i]))
		expect(byProvider.get("github")?.resources.map((r) => r.name)).toEqual([INTEGRATION_WORLD.brokenRepo])
		expect(byProvider.get("railway")?.status).toBe("stale")
		expect(byProvider.get("railway")?.unhealthyCount).toBe(1)
		expect(byProvider.get("prometheus")?.resources.map((r) => r.name)).toEqual([
			INTEGRATION_WORLD.failingScrapeTarget,
		])
		expect(Arr.map(output.available, (a) => a.provider)).toEqual([
			"gcp",
			"aws",
			"fleet",
			"vercel",
			"supabase",
			"chat",
			"search_console",
		])
		expect(markdown(result)).toContain("no successful update for 4 h")
	})

	it("never shows a scrape URL's token", async () => {
		const result = await runToolDirect(member, "list_integrations", { provider: "prometheus" })
		expect(markdown(result)).not.toContain("fixture-secret")
		expect(JSON.stringify(result.structuredContent)).not.toContain("fixture-secret")
	})

	it("points an agent at the GitHub tools but not a public MCP client, which cannot call them", async () => {
		const github = { provider: "github" }
		expect(markdown(await runToolDirect(member, "list_integrations", github, "chat"))).toContain(
			"list_source_repositories",
		)
		expect(markdown(await runToolDirect(member, "list_integrations", github))).not.toContain(
			"list_source_repositories",
		)
	})
})

describe("list_sources", () => {
	it("lists every integration as a source, worst health first, beside the default source", async () => {
		const result = await runToolDirect(member, "list_sources", {})
		const output = decode(ListSourcesOutput, result)
		const byName = new Map(Arr.map(output.sources, (s) => [s.name, s]))
		expect(byName.get(INTEGRATION_WORLD.failingScrapeTarget)).toMatchObject({
			platform: "prometheus",
			kind: "integration",
			status: "failing",
		})
		expect(output.sources.find((s) => s.platform === "railway")?.status).toBe("stale")
		expect(output.sources.find((s) => s.kind === "default")).toMatchObject({ status: "pending" })
		expect(Arr.every(output.sources, (s) => Str.startsWith("src_")(s.id))).toBe(true)
		expect(output.sources[0]?.status).toBe("failing")
		expect(JSON.stringify(result.structuredContent)).not.toContain("fixture-secret")
	})

	it("keeps source ids stable across calls", async () => {
		const ids = async () =>
			Arr.map(
				decode(ListSourcesOutput, await runToolDirect(member, "list_sources", {})).sources,
				(s) => s.id,
			).sort()
		expect(await ids()).toEqual(await ids())
	})
})

describe("ci_runs", () => {
	it("names the commit a red streak started on and hands compare_commits both full SHAs", async () => {
		const result = await runToolDirect(member, "ci_runs", { repository: "shop" }, "chat")
		const ci = decode(CiRunsOutput, result).pipelines.find((p) => p.pipeline === "CI")
		expect(ci?.red).toMatchObject({
			failedRuns: 3,
			firstFailedRevision: CI_WORLD.couponCommit,
			lastGreenRevision: CI_WORLD.base,
		})
		expect(markdown(result)).toContain(
			`compare_commits base="${CI_WORLD.base}" head="${CI_WORLD.couponCommit}"`,
		)
	})

	it("still finds the last green commit when only failures are listed", async () => {
		const result = await runToolDirect(
			member,
			"ci_runs",
			{ repository: "shop", result: "failure" },
			"chat",
		)
		const output = decode(CiRunsOutput, result)
		expect(Arr.every(output.runs, (run) => run.result === "failure")).toBe(true)
		expect(output.runs[0]?.failedJobs[0]?.job).toBe(CI_WORLD.failingJob)
		expect(output.pipelines.find((p) => p.pipeline === "CI")?.red?.lastGreenRevision).toBe(CI_WORLD.base)
	})

	it("says how many runs matched the result filter when the limit cut some off", async () => {
		const result = await runToolDirect(
			member,
			"ci_runs",
			{
				repository: "shop",
				result: "failure",
				limit: 1,
			},
			"chat",
		)
		const output = decode(CiRunsOutput, result)
		expect(output.runs).toHaveLength(1)
		expect(output.runsMatched).toBe(3)
		expect(markdown(result)).toContain("1 of 3 runs")
	})

	it("keeps the workflow summary when the result filter matches no run", async () => {
		const result = await runToolDirect(
			member,
			"ci_runs",
			{ repository: "shop", result: "cancellation" },
			"chat",
		)
		const output = decode(CiRunsOutput, result)
		expect(output.runs).toEqual([])
		expect(Arr.map(output.pipelines, (p) => p.pipeline).sort()).toEqual(["CI", "Deploy"])
		const text = markdown(result)
		expect(text).toContain("No run in this window matched `result=cancellation`")
		expect(text).not.toContain("No CI workflow runs in this window")
	})
})

describe("compare_commits", () => {
	it("lists what a service's latest deploy shipped", async () => {
		const result = await runToolDirect(member, "compare_commits", { service: "checkout" }, "chat")
		const output = decode(CompareCommitsOutput, result)
		expect(output.status).toBe("resolved")
		expect(Arr.map(output.commits, (c) => c.sha)).toEqual([
			CI_WORLD.head,
			CI_WORLD.retryCommit,
			CI_WORLD.couponCommit,
		])
	})

	it("narrows to the one commit between a last green and first red run", async () => {
		const result = await runToolDirect(
			member,
			"compare_commits",
			{
				base: CI_WORLD.base,
				head: CI_WORLD.couponCommit,
			},
			"chat",
		)
		expect(Arr.map(decode(CompareCommitsOutput, result).commits, (c) => c.title)).toEqual([
			"feat(cart): allow stacking two coupons",
		])
	})

	it("names the repository even when the range cannot be listed", async () => {
		const result = await runToolDirect(
			member,
			"compare_commits",
			{ base: CI_WORLD.head, head: CI_WORLD.base },
			"chat",
		)
		const output = decode(CompareCommitsOutput, result)
		expect(output.status).toBe("unavailable")
		expect(output.repository).toBe("acme/shop")
		expect(output.reason).toContain("swap them")
		expect(markdown(result)).toContain("Repository: acme/shop")
	})

	it("refuses a short SHA and says where full ones come from", async () => {
		const result = await runToolDirect(
			member,
			"compare_commits",
			{
				base: Str.slice(0, 12)(CI_WORLD.base),
				head: CI_WORLD.head,
			},
			"chat",
		)
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("full 40-character commit SHA")
	})
})

describe("sync_vercel", () => {
	it("is refused for a member who is not an org admin or engineer", async () => {
		const result = await runToolDirect(member, "sync_vercel", {})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain(Policy.denialFor("integrations:manage").message)
	})

	it("says where to connect Vercel when it is not connected", async () => {
		const result = await runToolDirect(admin, "sync_vercel", {})
		expect(markdown(result)).toContain("Vercel is not connected")
	})
})

describe("update_scrape_target", () => {
	it("is refused for a member who is not an org admin", async () => {
		const result = await runToolDirect(member, "update_scrape_target", {
			target: INTEGRATION_WORLD.failingScrapeTarget,
			enabled: false,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain(Policy.denialFor("scrape_targets:manage").message)
	})

	it("pauses a target for an admin and says it is paused", async () => {
		const result = await runToolDirect(admin, "update_scrape_target", {
			target: INTEGRATION_WORLD.failingScrapeTarget,
			enabled: false,
		})
		expect(decode(ScrapeTargetMutationOutput, result).target.enabled).toBe(false)
		expect(markdown(result)).toContain("Scraping is paused")
	})

	it("returns a target's URL without its token", async () => {
		const result = await runToolDirect(admin, "update_scrape_target", {
			target: "node-exporter",
			interval_seconds: 30,
		})
		expect(decode(ScrapeTargetMutationOutput, result).target.url).toBe("https://metrics.acme.dev/node")
		expect(markdown(result)).not.toContain("fixture-secret")
	})

	it("will not touch a target an integration manages", async () => {
		const result = await runToolDirect(admin, "update_scrape_target", {
			target: "PlanetScale acme",
			enabled: false,
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("managed by the planetscale integration")
	})
})

describe("create_scrape_target", () => {
	it("creates a scrape target and fires exactly one initial probe", async () => {
		const testDb = createTestDb()
		const probedTargets: Array<{ readonly orgId: string; readonly targetId: string }> = []
		const die = () => Effect.die(new Error("not used in MCP scrape target test"))
		const orgId = Schema.decodeSync(OrgId)("org_mcp_scrape_create")
		const layer = Layer.mergeAll(
			unimplementedMcpToolServices,
			ScrapeTargetsService.layer,
			Layer.succeed(ScrapeTargetRuntimeService, {
				listAllEnabled: die,
				authHeaders: die,
				recordScrapeResults: die,
				probe: (probeOrgId, targetId) =>
					Effect.sync(() => {
						probedTargets.push({ orgId: probeOrgId, targetId })
					}).pipe(
						Effect.as(
							new ScrapeTargetProbeResponse({
								success: true,
								lastScrapeAt: null,
								lastScrapeError: null,
							}),
						),
					),
			}),
			Layer.succeed(CurrentMcpTenant, {
				orgId,
				userId: Schema.decodeSync(UserId)("user_mcp_scrape_create"),
				roles: [Schema.decodeSync(RoleName)("org:admin")],
				permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("org:admin")]),
				authMode: "self_hosted",
			}),
		).pipe(
			Layer.provide(Layer.mergeAll(testDb.layer, EdgeCacheServiceLive)),
			Layer.provideMerge(Env.layer),
			Layer.provide(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						TINYBIRD_HOST: "https://api.tinybird.co",
						TINYBIRD_TOKEN: "test-token",
						MAPLE_AUTH_MODE: "self_hosted",
						MAPLE_ROOT_PASSWORD: "test-root-password",
						MAPLE_DEFAULT_ORG_ID: "default",
						MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
						MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
						INTERNAL_SERVICE_TOKEN: "test-internal-token",
					}),
				),
			),
		)

		try {
			const result = await Effect.runPromise(
				executeRegisteredMcpToolUnscoped(
					"create_scrape_target",
					{
						name: "mcp-node-exporter",
						url: "https://mcp-probe.example.com/metrics",
						interval_seconds: 30,
					},
					"mcp",
				).pipe(Effect.provide(layer)),
			)
			expect(result.isError).toBeFalsy()
			const output = decode(ScrapeTargetMutationOutput, result)
			expect(output.action).toBe("created")
			expect(output.target.name).toBe("mcp-node-exporter")
			expect(output.target.url).toBe("https://mcp-probe.example.com/metrics")
			expect(probedTargets).toEqual([{ orgId, targetId: output.target.id }])
		} finally {
			await testDb.close()
		}
	})
})
