import { playwright } from "@vitest/browser-playwright"
import { configDefaults, defineConfig } from "vitest/config"

const exclude = [...configDefaults.exclude, "**/.claude/**", "**/.context/**", "**/worktrees/**"]

export default defineConfig({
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
					include: ["src/**/*.browser.test.ts"],
					exclude,
					browser: {
						enabled: true,
						headless: true,
						provider: playwright(),
						instances: [{ browser: "chromium" }],
					},
				},
			},
		],
	},
})
