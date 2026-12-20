import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig } from "vitest/config"

const isolated = [
	"src/runtime/query-http-graph.custom-role.test.ts",
	"src/services/roles/ClerkRolesGateway.test.ts",
	"**/*.e2e.test.ts",
]

export default defineConfig({
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		exclude: [
			...configDefaults.exclude,
			// These entire files skip without a warehouse. Avoid loading their dependency graphs.
			...(process.env.CLICKHOUSE_E2E === "1" ? [] : ["**/*.clickhouse.e2e.test.ts"]),
			"**/.claude/**",
			"**/.context/**",
			"**/worktrees/**",
		],
		// Keep the large service graph in each fork. Suites that install global fakes
		// before import or use external services need a fresh process.
		pool: "forks",
		projects: [
			{
				extends: true,
				test: {
					name: "api",
					isolate: false,
					include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
					exclude: isolated,
				},
			},
			{ extends: true, test: { name: "api-isolated", include: isolated } },
		],
		// Builds the post-migration PGlite data directory that createTestDb boots
		// from. See test/pglite-snapshot.ts — without it every test pays a full
		// initdb inside WASM.
		globalSetup: ["../../packages/backend-testing/test/global-setup.ts"],
		// Generous timeouts: the DB-backed suites boot a fresh PGlite (WASM) per
		// test and some retry tests run real exponential backoff. Under CI's
		// parallel `turbo test`, CPU starvation stretches these past the 5s
		// default — without headroom a starved-but-correct test gets killed, and
		// the abandoned fiber then queries the torn-down PGlite ("PGlite is closed").
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
})
