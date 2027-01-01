import { uiRuntimeChecks } from "../../scripts/ui-runtime-plugin.mjs"
import { currentTestFrame } from "../../scripts/current-test-frame.mjs"
import { playwright } from "@vitest/browser-playwright"
import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
	plugins: [uiRuntimeChecks({ test: true })],
	test: {
		projects: [
			{
				extends: true,
				test: {
					name: "node",
					server: { deps: { inline: ["@effect/vitest"] } },
					environment: "node",
					include: ["src/**/*.test.ts"],
					exclude: [
						...configDefaults.exclude,
						"**/.claude/**",
						"**/.context/**",
						"**/worktrees/**",
						"src/**/*.browser.test.ts",
					],
				},
			},
			{
				extends: true,
				test: {
					name: "browser",
					include: ["src/**/*.browser.test.ts"],
					exclude: [
						...configDefaults.exclude,
						"**/.claude/**",
						"**/.context/**",
						"**/worktrees/**",
					],
					browser: {
						enabled: true,
						headless: true,
						provider: currentTestFrame(playwright()),
						instances: [{ browser: "chromium" }],
					},
				},
			},
		],
	},
})
