import { uiRuntimeChecks } from "../../scripts/ui-runtime-plugin.mjs"
import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig } from "vitest/config"

const APP_SWAP = "src/app-swap/**/*.test.ts"

export default defineConfig({
	plugins: [uiRuntimeChecks({ test: true })],
	resolve: { tsconfigPaths: true },
	test: {
		// Scenes render without a DOM: no DOM environment is needed.
		environment: "node",
		exclude: [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"],
		// As CI runs: file snapshots of rendered times must not depend on the machine's zone.
		env: { TZ: "UTC" },
		projects: [
			{ extends: true, test: { name: "web", include: ["src/**/*.test.ts"], exclude: [APP_SWAP] } },
			// Another app built on these pages replaces `@/app` at build time; this project does the same.
			{
				extends: true,
				resolve: {
					alias: [
						{
							find: /^@\/app$/,
							replacement: fileURLToPath(new URL("src/app-swap/acme-app.ts", import.meta.url)),
						},
					],
				},
				test: { name: "app-swap", include: [APP_SWAP] },
			},
		],
	},
})
