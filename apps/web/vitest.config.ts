import { uiRuntimeChecks } from "../../scripts/ui-runtime-plugin.mjs"
import { fileURLToPath } from "node:url"
import { configDefaults, defineConfig } from "vitest/config"

// Files that replace browser globals or reload modules need their own process.
const isolated = [
	"src/platform/*.test.ts",
	"src/root/**/*.test.ts",
	"src/time-zone-preference.test.ts",
	"src/pages/infra-integrations/vercel-*/*.test.ts",
	"src/pages/alerts/rule-editor/rule-editor.play.test.ts",
	"src/data/electric/collection.test.ts",
	"src/data/overview-layout.test.ts",
	"src/og/share-preview.test.ts",
]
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
			{
				extends: true,
				test: {
					name: "web",
					include: ["src/**/*.test.ts"],
					exclude: [APP_SWAP, ...isolated],
					isolate: false,
				},
			},
			{ extends: true, test: { name: "web-isolated", include: isolated } },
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
