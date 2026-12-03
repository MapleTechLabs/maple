// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { errorIssuePageSpec } from "../../native/pages/error-issue"
import { ISSUE_ID } from "../../native/pages/error-issue/fixture-wire"
import { issueIslandFixturePage } from "../../native/pages/error-issue/fixtures"
import { ISSUE_STATES, type IssueState } from "../../native/pages/error-issue/issue-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/error-issue?item=<state>`: the error issue page (Effect UI) inside the real shell, one
// state at a time, over the fixtures its parity test holds to the Foldkit baselines. The analyst
// states read the analyst's grants in the default shell.

const ITEMS = [
	"loaded",
	"occurrences",
	"activity",
	"grouping",
	"grouping-long",
	"stack-resolved",
	"stack-partial",
	"stack-missing-map",
	"no-context",
	"alert-kind",
	"merged",
	"held",
	"pull-request",
	"verification",
	"investigation",
	"anomalies",
	"attach-dialog",
	"severity-confirm",
	"loaded-analyst",
	"activity-analyst",
	"loading",
	"failed",
	"not-found",
] as const
type Item = (typeof ITEMS)[number]

const stateOf = (item: Item): IssueState =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(ISSUE_STATES, ([name]) => name === item),
			([, state]) => state,
		),
		(): IssueState => ({ answers: {} }),
	)

const labPage = (item: Item) => {
	const state = stateOf(item)
	return defineNativePage(
		"ErrorIssue",
		issueIslandFixturePage({ ...state.answers, liveChartEnv: true }, state.seed ?? {}),
		{
			...errorIssuePageSpec,
			props: (_route, envelope) => ({
				issueId: ISSUE_ID,
				search: state.search ?? {},
				...envelope,
				context: { ...envelope.context, requiresSession: state.analyst ?? false },
			}),
		},
	)
}

export const lab = nativeShellLab("Error issue", {
	path: "/lab/error-issue",
	items: ITEMS,
	route: AppRoute.ErrorIssue({ issueId: ISSUE_ID, search: {} }),
	orgId: "org_lab_error_issue",
	page: (item) => labPage(item),
})
