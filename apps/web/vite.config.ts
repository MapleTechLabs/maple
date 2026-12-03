import path from "node:path"
import tailwindcss from "@tailwindcss/vite"
import { Schema, Record as Rec, String as Str } from "effect"
import { type ConfigEnv, defineConfig, loadEnv, type Plugin, type UserConfig } from "vite"
import { siblingUrl } from "../../packages/infra/src/dev-urls.ts"
import { clerkJsUrl } from "../../packages/domain/src/clerk-js-url.ts"
import { versionManifest } from "./vite-plugin-version-manifest.ts"
import { brandHtml, brandOfConfig } from "./vite-plugin-brand.ts"
import { BRAND_IDS } from "../../packages/domain/src/brand.ts"
import { mapleSourceMaps } from "../../packages/alchemy-maple/src/Vite.ts"
import { webSourceMapsDir } from "./source-maps-dir.ts"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.String))

const envDir = path.resolve(import.meta.dirname, "../..")

// Every VITE_* key the app reads.
const overrideKeys = [
	"VITE_API_BASE_URL",
	"VITE_API_PUBLIC_URL",
	"VITE_BRAND",
	"VITE_INGEST_URL",
	"VITE_MAPLE_SELF_INGEST_URL",
	"VITE_ELECTRIC_SYNC_URL",
	"VITE_ELECTRIC_SYNC_DISABLED",
	"VITE_STATUS_PAGE_BASE_URL",
	"VITE_MAPLE_REGION",
	"VITE_MAPLE_REGION_APP_URLS",
	"VITE_MAPLE_AUTH_MODE",
	"VITE_CLERK_PUBLISHABLE_KEY",
	"VITE_CLERK_SIGN_IN_URL",
	"VITE_CLERK_SIGN_UP_URL",
	"VITE_CLERK_SATELLITE_DOMAIN",
	"VITE_SAFESIGHT_APP_URL",
	"VITE_MAPLE_INGEST_KEY",
	"VITE_COMMIT_SHA",
	"VITE_MAPLE_ENVIRONMENT",
	"VITE_MAPLE_REPLAY",
	"VITE_MAPLE_COOKIE_DOMAIN",
	"VITE_MAPLE_LAB",
	"VITE_MCP_URL",
] as const

/**
 * Fetch clerk-js while the app bundle downloads instead of after it runs, and open the
 * credentialed connection `clerk.load()` calls the Frontend API on.
 */
const clerkEarlyLoad = (publishableKey: string): Plugin => ({
	name: "maple-clerk-early-load",
	transformIndexHtml: () => {
		const href = clerkJsUrl(publishableKey)
		return [
			{
				tag: "link",
				attrs: { rel: "preload", as: "script", href, crossorigin: "anonymous" },
				injectTo: "head-prepend",
			},
			{
				tag: "link",
				attrs: { rel: "preconnect", href: new URL(href).origin },
				injectTo: "head-prepend",
			},
		]
	},
})

/**
 * `src/boot.ts` as its own module script ahead of the app's: Vite folds every script in
 * index.html into one graph, which would make Clerk's start wait for the whole app bundle.
 */
const earlyBoot = (): Plugin => {
	let base = "/"
	return {
		name: "maple-early-boot",
		config: (config) => {
			// Vite's own default root, so the inputs match it however the build is started.
			const root = path.resolve(config.root ?? process.cwd())
			return {
				build: {
					rolldownOptions: {
						input: {
							index: path.resolve(root, "index.html"),
							boot: path.resolve(root, "src/boot.ts"),
						},
					},
				},
			}
		},
		configResolved: (config) => {
			base = config.base
		},
		transformIndexHtml: {
			order: "post",
			handler(_html, context) {
				const chunk = Rec.values(context.bundle ?? {}).find(
					(output) => output.type === "chunk" && output.isEntry && output.name === "boot",
				)
				// A build without it would still work, just without the early start: fail loudly instead.
				if (context.bundle !== undefined && chunk === undefined) this.error("No `boot` entry chunk")
				return [
					{
						tag: "script",
						attrs: {
							type: "module",
							crossorigin: true,
							src: `${base}${chunk?.fileName ?? "src/boot.ts"}`,
						},
						injectTo: "head-prepend",
					},
				]
			},
		},
	}
}

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, envDir, "")

	if (process.env.PORTLESS_URL) {
		process.env.VITE_API_BASE_URL ??= siblingUrl("api")
		process.env.VITE_INGEST_URL ??= siblingUrl("ingest")
		process.env.VITE_ELECTRIC_SYNC_URL ??= siblingUrl("electric-sync")
		process.env.VITE_STATUS_PAGE_BASE_URL ??= siblingUrl("status")
	}
	process.env.VITE_MAPLE_AUTH_MODE ||= env.MAPLE_AUTH_MODE?.trim() || "self_hosted"
	process.env.VITE_CLERK_PUBLISHABLE_KEY ||= env.CLERK_PUBLISHABLE_KEY?.trim() || ""
	process.env.VITE_MAPLE_INGEST_KEY ||= env.MAPLE_OTEL_PUBLIC_INGEST_KEY?.trim() || ""
	process.env.VITE_MAPLE_COOKIE_DOMAIN ||= env.PUBLIC_MAPLE_COOKIE_DOMAIN?.trim() || ""

	const clerkKey = process.env.VITE_CLERK_PUBLISHABLE_KEY?.trim()
	const brandFallback = process.env.VITE_BRAND ?? env.VITE_BRAND

	// `.env*` files outrank process.env for VITE_* keys; `define` makes process.env win.
	const define: Record<string, string> = {}
	for (const key of overrideKeys) {
		const value = process.env[key]?.trim()
		if (value) define[`import.meta.env.${key}`] = encodeJson(value)
	}

	return {
		envDir,
		resolve: { tsconfigPaths: true },
		define,
		plugins: [
			tailwindcss(),
			// `/version.json`, which open tabs poll to offer a reload after a deploy (shell/version.ts).
			versionManifest(process.env.VITE_COMMIT_SHA?.trim() || ""),
			earlyBoot(),
			brandHtml(brandFallback),
			// Hidden maps with debug ids, moved out of the served client into `.maple/` for the
			// deploy to upload (`alchemy.run.ts`), one directory per brand. Build only.
			...BRAND_IDS.map((id) => ({
				...mapleSourceMaps({
					mapsDir: path.resolve(import.meta.dirname, "..", "..", webSourceMapsDir(id)),
				}),
				apply: (config: UserConfig, { command: run }: ConfigEnv) =>
					run === "build" && brandOfConfig(config, brandFallback) === id,
			})),
			...(Str.toLowerCase(process.env.VITE_MAPLE_AUTH_MODE?.trim()) === "clerk" && clerkKey
				? [clerkEarlyLoad(clerkKey)]
				: []),
		],
		build: {
			manifest: true,
			rolldownOptions: {
				// Eager chunks under ~2.5 MB, so each source map stays under the 10 MiB upload cap.
				// `entriesAware` keeps `boot` off the app's chunks; strict order keeps module init
				// order across them (without it the app throws at startup).
				output: {
					strictExecutionOrder: true,
					codeSplitting: {
						groups: [
							{ name: "vendor", test: /node_modules/, maxSize: 2_500_000, entriesAware: true },
							{
								name: "kit",
								test: /\/(packages|lib)\//,
								maxSize: 2_500_000,
								entriesAware: true,
							},
							{
								name: "app",
								test: /\/apps\/web\/src\//,
								maxSize: 2_500_000,
								entriesAware: true,
							},
						],
					},
				},
			},
		},
	}
})
