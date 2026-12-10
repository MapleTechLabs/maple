// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { DependenciesPage } from "./DependenciesPage"
import { DependenciesProps } from "./model"
import { preloadQuery } from "../../../queries/define"
import { ListDependencyRepositories } from "../../../queries/security-dependencies"
import { ListDependencyFindings } from "../../../queries/security-dependencies"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const dependenciesPageSpec: NativePageSpec<"SecurityDependencies", DependenciesProps> = {
	routes: ["SecurityDependencies"],
	// One instance across scopes and panes, so a scope change reads nothing again.
	key: () => "security-dependencies",
	propsSchema: DependenciesProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: breadcrumbsOf("dependencies"),
	// The rail's Dependencies link warms both reads the page needs first.
	preload: (_route, envelope) => [
		preloadQuery(ListDependencyRepositories, { orgId: envelope.context.orgId }),
		preloadQuery(ListDependencyFindings, { orgId: envelope.context.orgId }),
	],
}

/** `/security/dependencies`, in the Security frame. */
export const page = defineNativePage("SecurityDependencies", DependenciesPage, dependenciesPageSpec)
