// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { SupabaseListPage, SupabaseListProps } from "./SupabaseListPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const supabaseListPageSpec: NativePageSpec<"InfraSupabase", typeof SupabaseListProps.Type> = {
	routes: ["InfraSupabase"],
	propsSchema: SupabaseListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Supabase" }],
	hasSource: true,
}

/** `/infra/supabase`: the projects, or the connect on-ramp. One instance per org; search arrives as props. */
export const page = defineNativePage("InfraSupabase", SupabaseListPage, supabaseListPageSpec)
