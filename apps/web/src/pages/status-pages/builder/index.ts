// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { BUILDER_BREADCRUMBS, BuilderPage, BuilderProps } from "./BuilderPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const statusPageNewSpec: NativePageSpec<"StatusPageNew", BuilderProps> = {
	routes: ["StatusPageNew"],
	propsSchema: BuilderProps,
	// The method follows the address; the builder keeps its edits when it changes.
	props: (route, envelope) => ({ setup: route.search.setup ?? null, ...envelope }),
	breadcrumbs: BUILDER_BREADCRUMBS,
}

/** `/status-pages/new`: set up with a coding agent or in the one-screen builder. */
export const page = defineNativePage("StatusPageNew", BuilderPage, statusPageNewSpec)
