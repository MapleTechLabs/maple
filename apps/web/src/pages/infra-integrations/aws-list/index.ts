// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { AwsListPage } from "./AwsListPage"
import { AwsListProps } from "./def"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const awsListPageSpec: NativePageSpec<"InfraAws", AwsListProps> = {
	routes: ["InfraAws"],
	propsSchema: AwsListProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: [{ label: "Infrastructure", href: "/infra" }, { label: "AWS" }],
	hasSource: true,
}

/** `/infra/aws`: the connected accounts' streamed resources, or the on-ramp while none sends any. */
export const page = defineNativePage("InfraAws", AwsListPage, awsListPageSpec)
