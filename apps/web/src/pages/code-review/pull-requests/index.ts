// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../kit/Layout"
import { PullRequestsProps } from "./def"
import { PullRequestsPage } from "./PullRequestsPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const pullRequestsPageSpec: NativePageSpec<"CodeReviewPullRequests", PullRequestsProps> = {
	routes: ["CodeReviewPullRequests"],
	key: () => "code-review-pull-requests",
	propsSchema: PullRequestsProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf("pull-requests"),
}

/** `/code-review/pull-requests`: the Pull requests tab. */
export const page = defineNativePage("CodeReviewPullRequests", PullRequestsPage, pullRequestsPageSpec)
