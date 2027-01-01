import { uiRuntimeChecks } from "../../scripts/ui-runtime-plugin.mjs"
import { currentTestFrame } from "../../scripts/current-test-frame.mjs"
import { playwright } from "@vitest/browser-playwright"
import { configDefaults, defineConfig } from "vitest/config"

const exclude = [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"]

export default defineConfig({
	plugins: [uiRuntimeChecks({ test: true })],
	resolve: { tsconfigPaths: true },
	test: {
		projects: [
			{
				extends: true,
				test: {
					name: "node",
					// Scenes render without a DOM: no DOM environment is needed.
					environment: "node",
					include: ["src/**/*.test.ts"],
					exclude: [...exclude, "src/**/*.browser.test.ts"],
				},
			},
			{
				extends: true,
				// Code that reads layout or dispatches real DOM events runs in Chromium.
				test: {
					name: "browser",
					setupFiles: ["./vitest-setup.ts"],
					include: ["src/**/*.browser.test.ts"],
					exclude,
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
