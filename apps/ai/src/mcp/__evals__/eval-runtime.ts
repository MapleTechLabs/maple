import { ConfigProvider, Effect, Layer, ManagedRuntime, Schema } from "effect"
import * as Policy from "@maple/domain/policy"
import { McpToolPlatformLive, mcpServicesWithFeatureFlags } from "../../runtime/mcp-tool-graph"
import { McpRuntimeServicesLive } from "../tools/runtime-services"
import {
	OrganizationFeatureFlagsService,
	type OrganizationFeatureFlagsRequirements,
} from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { Env } from "@maple/backend/platform/Env"
import type { Database } from "@maple/backend/platform/DatabaseLive"
import type { ExternalDataSourceService } from "@maple/backend/services/data-sources/ExternalDataSourceService"
import type { DataSourcePersistenceError } from "@maple/domain/data-sources"
import { WorkerEnvironment } from "@maple/infra/worker-runtime"
import { createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { McpToolExecutor } from "../dispatcher"
import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import { EVAL_TENANT, FIXTURES, jsonDepth, MAX_STRUCTURED_OUTPUT_DEPTH } from "./utils"
import { RoleName, type TenantContext } from "@maple/domain/http"
import { SandboxFetcher } from "@maple/backend/platform/bindings"
import { fakeableWarehouseLayer } from "./fake-warehouse"

const INTERNAL_TOKEN = "eval-internal-token"

const testEnv = (extra: Readonly<Record<string, string>>): Record<string, string> => ({
	PORT: "3472",
	TINYBIRD_HOST: "https://maple-eval.tinybird.co",
	TINYBIRD_TOKEN: "eval-token",
	// Lets run_sql mint its org-scoped token locally and reach the fake warehouse like any query.
	TINYBIRD_SIGNING_KEY: "eval-signing-key",
	TINYBIRD_WORKSPACE_ID: "eval-workspace",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "eval-root-password",
	MAPLE_DEFAULT_ORG_ID: FIXTURES.orgId,
	INTERNAL_SERVICE_TOKEN: INTERNAL_TOKEN,
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "eval-lookup-key",
	MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
	MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
	...extra,
})

export interface EvalRuntime {
	// oxlint-disable-next-line typescript/no-explicit-any
	readonly runtime: ManagedRuntime.ManagedRuntime<any, never>
	readonly tenant: TenantContext
	/** The PGlite database behind the runtime, for seeding rows (`executeSql`). */
	readonly testDb: TestDb
	readonly dispose: () => Promise<void>
}

/**
 * Build a node runtime for the app services backed by an in-memory PGlite DB +
 * test config (the Worker's service graph, with PGlite in place of Hyperdrive).
 * The warehouse driver is faked via `installFakeWarehouse` (real otherwise):
 * this runtime uses the REAL WarehouseQueryService. The returned `requestLayer`
 * carries the already-resolved MCP tenant, matching the post-auth dispatcher
 * context shared by HTTP and RPC.
 */
export const makeEvalRuntime = (
	featureFlags: Layer.Layer<
		OrganizationFeatureFlagsService,
		never,
		OrganizationFeatureFlagsRequirements
	> = OrganizationFeatureFlagsService.layer,
	/** Fake data source drivers; the runtime then also serves the service, for seeding. */
	dataSources?: Layer.Layer<ExternalDataSourceService, DataSourcePersistenceError, Database | Env>,
	/** Config on top of the test defaults, e.g. what turns status page custom domains on. */
	extraEnv: Readonly<Record<string, string>> = {},
): EvalRuntime => {
	const testDb = createTestDb()
	const env = testEnv(extraEnv)

	const configLive = ConfigProvider.layer(ConfigProvider.fromUnknown(env))
	const envLive = Env.layer.pipe(Layer.provide(configLive))
	const databaseLive = testDb.layer
	const workerEnvLive = Layer.succeed(WorkerEnvironment, env as Record<string, unknown>)

	const services =
		dataSources === undefined
			? mcpServicesWithFeatureFlags(featureFlags)
			: Layer.mergeAll(mcpServicesWithFeatureFlags(featureFlags, dataSources), dataSources)
	// The tools' own services are served beside the executor, so a world can seed through them.
	const layer = Layer.mergeAll(
		services,
		McpRuntimeServicesLive.pipe(Layer.provide(featureFlags), Layer.provide(McpToolPlatformLive)),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				configLive,
				envLive,
				databaseLive,
				workerEnvLive,
				SandboxFetcher.none,
				fakeableWarehouseLayer,
			),
		),
	)
	// `as any`: the residual requirement set is satisfied at runtime.
	// The lint type checker reads `make(any)` as already `<any, never>`; tsc infers `<unknown, unknown>`.
	// oxlint-disable-next-line typescript/no-explicit-any, typescript/no-unnecessary-type-assertion
	const runtime = ManagedRuntime.make(layer as any) as ManagedRuntime.ManagedRuntime<any, never>

	return {
		runtime,
		tenant: EVAL_TENANT,
		testDb,
		dispose: async () => {
			await runtime.dispose()
			await testDb.close()
		},
	}
}

/** A person who may run queries on connected data sources: the role the data source tools are exercised under. */
export const ENGINEER_CALLER = { roles: [Schema.decodeSync(RoleName)("org:engineer")] }

/**
 * The same runtime, called by someone else, holding what their roles grant unless `permissions`
 * says otherwise. `EVAL_TENANT` alone holds no role and names no starter.
 */
export const asCaller = (
	rt: EvalRuntime,
	caller: Pick<TenantContext, "roles"> &
		Partial<Pick<TenantContext, "permissions" | "userId" | "turnOrigin" | "turnStarter" | "scopes">>,
): EvalRuntime => ({ ...rt, tenant: { ...rt.tenant, permissions: Policy.grantsOf(caller.roles), ...caller } })

class StructuredOutputTooDeep extends Schema.TaggedError<StructuredOutputTooDeep>()(
	"@maple/ai/evals/StructuredOutputTooDeep",
	{ message: Schema.String },
) {}

/**
 * Invoke a tool handler directly (no LLM) through the eval runtime + request
 * layer. Used to validate the full-execution wiring without spending an LLM call.
 */
export const runToolDirect = async (
	rt: EvalRuntime,
	name: string,
	params: unknown,
	surface: McpToolSurface = "mcp",
	// oxlint-disable-next-line typescript/no-explicit-any
): Promise<any> => {
	return rt.runtime.runPromise(
		McpToolExecutor.pipe(
			Effect.flatMap((executor) => executor.execute(rt.tenant, name, params, surface)),
			// Every tool run here is held to the depth bound clients enforce on results.
			Effect.tap((result) => {
				const depth = jsonDepth(result.structuredContent)
				return depth > MAX_STRUCTURED_OUTPUT_DEPTH
					? Effect.fail(
							new StructuredOutputTooDeep({
								message: `${name} structuredContent nests ${depth} levels deep`,
							}),
						)
					: Effect.void
			}),
		),
	)
}

/** The markdown a tool rendered: its one text block. Typed output is on `structuredContent`. */
export const markdown = (result: unknown): string => {
	const content = (result as { readonly content?: ReadonlyArray<{ readonly text?: string }> }).content
	return content?.[0]?.text ?? ""
}
