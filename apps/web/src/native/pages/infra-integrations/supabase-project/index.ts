// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { PROVIDERS } from "../../../../page/kit/providers"
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SupabaseProjectPage, SupabaseProjectProps } from "./SupabaseProjectPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const supabaseProjectPageSpec: NativePageSpec<"InfraSupabaseProject", SupabaseProjectProps> = {
	routes: ["InfraSupabaseProject"],
	key: (route) => `InfraSupabaseProject:${route.projectRef}`,
	propsSchema: SupabaseProjectProps,
	props: (route, envelope) => ({ projectRef: route.projectRef, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: PROVIDERS.supabase.name, href: PROVIDERS.supabase.infraHref },
	],
	hasSource: true,
}

/** `/infra/supabase/$projectRef`: one instance per project ref; a window change arrives as props. */
export const page = defineNativePage("InfraSupabaseProject", SupabaseProjectPage, supabaseProjectPageSpec)
