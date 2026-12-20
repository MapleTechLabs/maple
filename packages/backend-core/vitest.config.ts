import { configDefaults, defineConfig } from "vitest/config"

const isolated = ["src/services/org/shadow-directory.test.ts", "**/*.e2e.test.ts"]

export default defineConfig({
	test: {
		environment: "node",
		exclude: [
			...configDefaults.exclude,
			...(process.env.CLICKHOUSE_E2E === "1" ? [] : ["**/*.clickhouse.e2e.test.ts"]),
			...(process.env.TINYBIRD_LOCAL_E2E === "1" ? [] : ["**/*.tinybird.e2e.test.ts"]),
			"**/.claude/**",
			"**/.context/**",
			"**/worktrees/**",
		],
		pool: "forks",
		projects: [
			{
				extends: true,
				test: {
					name: "backend-core",
					isolate: false,
					include: ["src/**/*.test.ts"],
					exclude: isolated,
				},
			},
			{ extends: true, test: { name: "backend-core-isolated", include: isolated } },
		],
		globalSetup: ["../backend-testing/test/global-setup.ts"],
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
})
