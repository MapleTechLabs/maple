import type { NativePageEntry } from "../pages"
import * as CodeReviewAnalytics from "../../pages/code-review/analytics"
import * as CodeReviewCi from "../../pages/code-review/ci"
import * as CodeReviewIssues from "../../pages/code-review/issues"
import * as CodeReviewPullRequests from "../../pages/code-review/pull-requests"
import * as CodeReviewSettings from "../../pages/code-review/settings"
import * as CodeReviewTeam from "../../pages/code-review/team"

export const entries: ReadonlyArray<NativePageEntry> = [
	CodeReviewAnalytics.page.native,
	CodeReviewIssues.page.native,
	CodeReviewPullRequests.page.native,
	CodeReviewTeam.page.native,
	CodeReviewSettings.page.native,
	CodeReviewCi.page.native,
]
