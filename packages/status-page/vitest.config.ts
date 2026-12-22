import { playwright } from "@vitest/browser-playwright"
import { configDefaults, defineConfig } from "vitest/config"

const exclude = [...configDefaults.exclude, "**/.context/**"]

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "node",
					environment: "node",
					include: ["src/**/*.test.ts"],
					exclude: [...exclude, "src/**/*.browser.test.ts"],
				},
			},
			{
				// The pages' inline scripts run in Chromium.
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
