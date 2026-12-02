// Plain tsc cannot load `.astro` files, so imports of one resolve here as Astro's component factory.
declare module "*.astro" {
	import type { AstroComponentFactory } from "astro/runtime/server/index.js"
	const component: AstroComponentFactory
	export default component
}
