// Astro types unknown env keys as `any`; every key the site reads is declared here.
interface ImportMetaEnv {
	readonly AUTUMN_SECRET_KEY?: string
	readonly GITHUB_TOKEN?: string
	readonly PUBLIC_CLERK_PUBLISHABLE_KEY?: string
	readonly PUBLIC_INGEST_URL?: string
	readonly PUBLIC_MAPLE_COOKIE_DOMAIN?: string
	readonly PUBLIC_MAPLE_INGEST_KEY?: string
}

interface ImportMeta {
	readonly env: ImportMetaEnv
}

// Plain tsc cannot load `.astro` files (only Astro's language plugin can), so imports of one
// resolve here, typed as the component factory the Astro compiler emits as its default export.
declare module "*.astro" {
	import type { AstroComponentFactory } from "astro/runtime/server/index.js"
	const component: AstroComponentFactory
	export default component
}
