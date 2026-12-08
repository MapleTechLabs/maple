// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../kit/Layout"
import { TeamProps } from "./def"
import { TeamPage } from "./TeamPage"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const teamPageSpec: NativePageSpec<"CodeReviewTeam", TeamProps> = {
	routes: ["CodeReviewTeam"],
	key: () => "code-review-team",
	propsSchema: TeamProps,
	props: (route, envelope) => ({ search: route.search, ...envelope }),
	breadcrumbs: breadcrumbsOf("team"),
}

/** `/code-review/team`. */
export const page = defineNativePage("CodeReviewTeam", TeamPage, teamPageSpec)
