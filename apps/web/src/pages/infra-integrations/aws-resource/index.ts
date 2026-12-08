// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { AwsResourcePage, AwsResourceProps } from "./AwsResourcePage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const awsResourcePageSpec: NativePageSpec<"InfraAwsResource", AwsResourceProps> = {
	routes: ["InfraAwsResource"],
	key: (route) =>
		`${route.kind}:${route.name}:${route.search.cluster ?? ""}:${route.search.region ?? ""}:${route.search.account ?? ""}`,
	propsSchema: AwsResourceProps,
	props: (route, envelope) => ({ kind: route.kind, name: route.name, search: route.search, ...envelope }),
	breadcrumbs: [
		{ label: "Infrastructure", href: "/infra" },
		{ label: "AWS", href: "/infra/aws" },
	],
	hasSource: true,
}

/** `/infra/aws/$kind/$name`: one resource's charts; another resource is a new instance. */
export const page = defineNativePage("InfraAwsResource", AwsResourcePage, awsResourcePageSpec)
