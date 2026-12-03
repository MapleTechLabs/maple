import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
	resolve: { tsconfigPaths: true },
	test: {
		// Scenes render without a DOM: no DOM environment is needed.
		environment: "node",
		include: ["src/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"],
		// As CI runs: file snapshots of rendered times must not depend on the machine's zone.
		env: { TZ: "UTC" },
	},
})
