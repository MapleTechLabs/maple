// @ts-check
import { defineConfig } from "astro/config"
import tailwindcss from "@tailwindcss/vite"

// One static page. No integrations and no client framework: the only script is the theme switch.
export default defineConfig({
	site: "https://safesight.dev",
	trailingSlash: "ignore",
	compressHTML: true,
	vite: {
		plugins: [tailwindcss()],
	},
})
