// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../kit/Layout"
import { IssuesProps } from "./def"
import { IssuesPage } from "./IssuesPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const issuesPageSpec: NativePageSpec<"CodeReviewIssues", IssuesProps> = {
	routes: ["CodeReviewIssues"],
	key: () => "code-review-issues",
	propsSchema: IssuesProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf("issues"),
}

/** `/code-review/issues`: the Issues tab. */
export const page = defineNativePage("CodeReviewIssues", IssuesPage, issuesPageSpec)
