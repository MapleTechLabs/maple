// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Dev only: keeps native pages' state across Vite reloads. The Foldkit plugin turns every edit
 * into a full reload; just before it, Effect UI's hot hook writes each mounted root's Model and
 * query results to sessionStorage, and `BrowserHost.mountEffect` adopts them on the next mount.
 */
/** Effect UI's save hook: set on the window while a root is mounted. */
const isSaveHook = (value: unknown): value is () => void => typeof value === "function"

if (import.meta.hot) {
	const hotKey = Symbol.for("@effect/ui/hot")
	import.meta.hot.on("vite:beforeFullReload", () => {
		const hooks: { readonly [key: symbol]: unknown } = globalThis
		const save = hooks[hotKey]
		if (isSaveHook(save)) save()
	})
}
