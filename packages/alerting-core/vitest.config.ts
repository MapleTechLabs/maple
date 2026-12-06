import { configDefaults, defineConfig } from "vitest/config"

// The package's own config, so tools that look upward (the oracle gap check) stop here instead of
// loading the root workspace config. The oracle files (`*.oracle.test.ts`) run with the suite.
export default defineConfig({
	test: {
		environment: "node",
		include: ["src/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"],
	},
})
