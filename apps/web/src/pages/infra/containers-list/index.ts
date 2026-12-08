// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ContainersListPage } from "./ContainersListPage"
import { ContainersListProps } from "./def"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const containersListPageSpec: NativePageSpec<"InfraContainers", ContainersListProps> = {
	routes: ["InfraContainers"],
	propsSchema: ContainersListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "Containers" }],
}

/** `/infra/containers`: the container fleet. One instance per org; search changes arrive as props. */
export const page = defineNativePage("InfraContainers", ContainersListPage, containersListPageSpec)
