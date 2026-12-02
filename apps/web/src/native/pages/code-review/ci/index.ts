// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../kit/Layout"
import { CiPage } from "./CiPage"
import { CiProps } from "./def"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const ciPageSpec: NativePageSpec<"CodeReviewCi", CiProps> = {
	routes: ["CodeReviewCi"],
	key: () => "code-review-ci",
	propsSchema: CiProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf("ci"),
}

/** `/code-review/ci`: the CI tab. */
export const page = defineNativePage("CodeReviewCi", CiPage, ciPageSpec)
