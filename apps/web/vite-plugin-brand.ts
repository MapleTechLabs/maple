import { Array as Arr, Option, Schema, String as Str } from "effect"
import type { Plugin, UserConfig } from "vite"
import { BRANDS, brandIdOf, type BrandId } from "../../packages/domain/src/brand.ts"
import { SAFESIGHT_MARK_PATH } from "../../packages/views/src/ui/icons.generated.ts"

const ASSETS = "/brand/safesight"

/** Replaces one exact substring; a miss means index.html changed under the plugin, so fail the build. */
const swap = (html: string, from: string, to: string): string => {
	if (!Str.includes(from)(html)) throw new Error(`vite-plugin-brand: "${from}" not found in index.html`)
	return Str.replace(from, to)(html)
}

const ENTRY = `<script type="module" src="/src/entry.ts"></script>`

/**
 * A still splash: the Maple one animates its own tree, which Safesight does not have. It keeps the
 * `maple-bootshell` class, which the root (and a lab) removes once it has drawn.
 */
const safesightSplash = (caption: string) => `<div id="app">
			<div class="maple-bootshell" role="status" aria-label="Loading Safesight" style="position:fixed;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:20px;background:var(--boot-bg,#10161a)">
				<style>
					html.light [aria-label="Loading Safesight"] { --boot-bg: #fff; --boot-muted: #5c6866; }
				</style>
				<svg viewBox="0 0 739 739" width="56" height="56" aria-hidden="true" style="color:#2bb3a3">
					<path fill-rule="evenodd" fill="currentColor" d="${SAFESIGHT_MARK_PATH}" />
				</svg>
				<p style="margin:0;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:var(--boot-muted,#8a9a98)">${caption}</p>
			</div>
		</div>
		${ENTRY}`

const decodeDefined = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

/**
 * The brand a build is for. The deploy builds each Worker with its own `VITE_BRAND` as an inline
 * `define`, which outranks the config file's, so it wins over the process env (`fallback`).
 */
export const brandOfConfig = (config: Pick<UserConfig, "define">, fallback: string | undefined): BrandId =>
	brandIdOf(Option.getOrElse(decodeDefined(config.define?.["import.meta.env.VITE_BRAND"]), () => fallback))

/**
 * Where a brand's build writes. Maple keeps Vite's default; another brand builds beside it in the
 * same deploy, so it gets its own (gitignored) directory instead of emptying Maple's.
 */
export const brandOutDir = (id: BrandId): string | undefined =>
	id === "maple" ? undefined : `.maple/dist-${id}`

/**
 * Brands index.html at build time: `data-brand` on <html> (the tokens key off it) and, for
 * Safesight, its title, descriptions, icons, manifest and boot splash. `fallback` is the process
 * env's `VITE_BRAND`, used when the build's own `define` names none.
 */
export const brandHtml = (fallback: string | undefined): Plugin => {
	let id: BrandId = brandIdOf(fallback)
	return {
		name: "maple:brand-html",
		// Ahead of the Cloudflare plugin, whose environments derive their outDirs from this one.
		enforce: "pre",
		config: (config) => {
			id = brandOfConfig(config, fallback)
			const outDir = brandOutDir(id)
			return outDir === undefined ? undefined : { build: { outDir } }
		},
		transformIndexHtml: {
			order: "pre",
			handler: (source) => brandIndexHtml(source, id),
		},
	}
}

/** The index.html rewrite for one brand. */
export const brandIndexHtml = (source: string, id: BrandId): string => {
	const html = swap(source, `<html lang="en">`, `<html lang="en" data-brand="${id}">`)
	if (id === "maple") return html
	const brand = BRANDS[id]
	const maple = BRANDS.maple
	const steps: ReadonlyArray<readonly [string, string]> = [
		["<title>Maple</title>", `<title>${brand.name}</title>`],
		[
			`<meta property="og:title" content="Maple" />`,
			`<meta property="og:title" content="${brand.name}" />`,
		],
		[
			`<meta name="twitter:title" content="Maple" />`,
			`<meta name="twitter:title" content="${brand.name}" />`,
		],
		[
			`<meta property="og:image" content="/og-image.png" />`,
			`<meta property="og:image" content="${ASSETS}/og-image.png" />`,
		],
		[
			`<meta name="twitter:image" content="/og-image.png" />`,
			`<meta name="twitter:image" content="${ASSETS}/og-image.png" />`,
		],
		[`href="/favicon.svg"`, `href="${ASSETS}/favicon.svg"`],
		[`href="/favicon.ico"`, `href="${ASSETS}/favicon.ico"`],
		[`href="/logo192.png"`, `href="${ASSETS}/logo192.png"`],
		[`href="/manifest.json"`, `href="${ASSETS}/manifest.json"`],
		[`content="${maple.themeColor}"`, `content="${brand.themeColor}"`],
	]
	const branded = Arr.reduce(steps, html, (acc, [from, to]) => swap(acc, from, to))
	if (!Str.includes(maple.description)(branded))
		throw new Error("vite-plugin-brand: the Maple description is not in index.html")
	const described = Str.replaceAll(maple.description, brand.description)(branded)
	const start = Str.indexOf(`<div id="app">`)(described)
	const end = Str.indexOf(ENTRY)(described)
	if (Option.isNone(start) || Option.isNone(end))
		throw new Error("vite-plugin-brand: boot splash markers not found")
	return (
		Str.slice(0, start.value)(described) +
		safesightSplash(brand.loadingCaption) +
		Str.slice(end.value + ENTRY.length)(described)
	)
}
