import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
	resolve: { tsconfigPaths: true },
	test: {
		// Scene and Story run on VNodes: no DOM environment is needed.
		environment: "node",
		include: ["src/**/*.test.ts"],
		exclude: [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"],
		setupFiles: ["./src/vitest-setup.ts"],
		// As CI runs: file snapshots of rendered times must not depend on the machine's zone.
		env: { TZ: "UTC" },
		server: { deps: { inline: ["foldkit", "@foldkit/ui"] } },
	},
})
