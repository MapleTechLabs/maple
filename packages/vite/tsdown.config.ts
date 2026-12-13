import { defineConfig } from "tsdown"

export default defineConfig({
	entry: { index: "./src/index.ts" },
	format: "esm",
	dts: { tsconfig: "../tsconfig.vite.dts.json" },
	outDir: "dist",
	// Bundle the private @maple/math and @maple/sourcemaps packages. effect stays a dependency: one copy for the
	// plugin and its platform layer. vite is the user's own.
	deps: {
		neverBundle: ["effect", /^@effect\//, "vite"],
		alwaysBundle: [/^@maple\//],
		onlyImport: ["effect", /^@effect\//, "vite", /^node:/],
	},
})
