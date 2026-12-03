// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { ContainerDetailPage, ContainerDetailProps } from "./ContainerDetailPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const containerDetailPageSpec: NativePageSpec<"InfraContainer", ContainerDetailProps> = {
	routes: ["InfraContainer"],
	key: (route) => route.containerName,
	propsSchema: ContainerDetailProps,
	props: (route, envelope) => ({ containerName: route.containerName, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "Containers", href: "/infra/containers" },
	],
	hasSource: true,
}

/** `/infra/containers/$containerName`: one instance per container name; a window change arrives as props. */
export const page = defineNativePage("InfraContainer", ContainerDetailPage, containerDetailPageSpec)
