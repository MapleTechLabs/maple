import { uiRuntimeChecks } from "../../scripts/ui-runtime-plugin.mjs"
import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
	plugins: [uiRuntimeChecks({ test: true })],
	resolve: { tsconfigPaths: true },
	test: {
		// Scene and Story run on VNodes: no DOM environment is needed.
		environment: "node",
		include: ["src/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"],
	},
})
