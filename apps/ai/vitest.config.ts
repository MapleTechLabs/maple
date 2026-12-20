import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig } from "vitest/config"

const isolated = ["src/mcp/tools/__tests__/status-page-tools.test.ts", "src/chat/ChatSession.test.ts"]

export default defineConfig({
	resolve: {
		alias: {
			"@": fileURLToPath(new URL("./src", import.meta.url)),
		},
	},
	test: {
		environment: "node",
		exclude: [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"],
		// Keep the large service graph in each fork. Suites that install global fakes
		// before import or use external services need a fresh process.
		pool: "forks",
		projects: [
			{
				extends: true,
				test: { name: "ai", isolate: false, include: ["src/**/*.test.ts"], exclude: isolated },
			},
			{ extends: true, test: { name: "ai-isolated", include: isolated } },
		],
		// Backend and worker tests share the same migrated PGlite snapshot.
		globalSetup: ["../../packages/backend-testing/test/global-setup.ts"],
		// Same headroom as apps/api, and for the same reasons: PGlite-per-test, real
		// exponential backoff in the retry suites, and CPU starvation under a
		// parallel `turbo test` stretching both past the 5s default.
		testTimeout: 60_000,
		hookTimeout: 60_000,
	},
})
