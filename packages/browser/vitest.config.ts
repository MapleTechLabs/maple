import { playwright } from "@vitest/browser-playwright"
import { currentTestFrame } from "../../scripts/current-test-frame.mjs"
import { configDefaults, defineConfig } from "vitest/config"

export default defineConfig({
	resolve: { dedupe: ["react", "react-dom"] },
	test: {
		projects: [
			{
				test: {
					name: "node",
					server: { deps: { inline: ["@effect/vitest"] } },
					environment: "node",
					include: ["src/**/*.test.{ts,tsx}"],
					exclude: [
						...configDefaults.exclude,
						"**/.claude/**",
						"**/.context/**",
						"**/worktrees/**",
						"src/**/*.browser.test.{ts,tsx}",
					],
				},
			},
			{
				test: {
					name: "browser",
					include: ["src/**/*.browser.test.{ts,tsx}"],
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
