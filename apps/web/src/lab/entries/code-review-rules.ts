// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { GithubPrReviewConfigResponse, GithubPrReviewSettingsResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Schema } from "effect"
import { defineNativePage } from "../../native/island"
import { settingsPageSpec } from "../../native/pages/code-review/settings"
import { settingsIslandFixturePage } from "../../native/pages/code-review/settings/fixtures"
import { type SettingsAnswers, STATUS } from "../../native/pages/code-review/settings/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-rules?item=<state>`: the Code Review Settings tab's default review rules (Effect
// UI) inside the real shell as two roles see them. An engineer may edit the rules but not turn
// automatic approval on, unless it is saved on (then they may turn it off); an admin may do both.
// The repository items open one repository's rules over these defaults; a public repository's Maple
// tools stay off. Save changes nothing: the fixture rules exist nowhere to write to.

const ITEMS = ["engineer", "admin", "engineer-approval-on", "repo-private", "repo-public"] as const

const rules = (approvalOn: boolean) =>
	Schema.decodeSync(GithubPrReviewSettingsResponse)({
		settings: {
			defaults: {
				instructions: "Flag any query that does not filter by organization.",
				ignorePaths: ["docs/", "*.snap"],
				autoApprove: approvalOn,
			},
		},
	})

const NO_OVERRIDES = Schema.decodeSync(GithubPrReviewConfigResponse)({ config: {} })

const answersOf = (item: (typeof ITEMS)[number]): SettingsAnswers => {
	const base = { settings: { ok: rules(false) }, github: { ok: STATUS } }
	const engineer = Policy.grantsOf(["org:engineer"])
	switch (item) {
		case "engineer":
			return { ...base, grants: engineer }
		case "admin":
			return { ...base, grants: Policy.grantsOf(["org:admin"]) }
		case "engineer-approval-on":
			return { ...base, settings: { ok: rules(true) }, grants: engineer }
		// The fixture's second repository is private, its first public.
		case "repo-private":
			return { ...base, grants: engineer, configure: { repo: 1, config: { ok: NO_OVERRIDES } } }
		case "repo-public":
			return { ...base, grants: engineer, configure: { repo: 0, config: { ok: NO_OVERRIDES } } }
	}
}

export const lab = nativeShellLab("Code review rules", {
	path: "/lab/code-review-rules",
	items: ITEMS,
	route: AppRoute.CodeReviewSettings(),
	orgId: "org_acme",
	page: (item) =>
		defineNativePage("CodeReviewSettings", settingsIslandFixturePage(answersOf(item)), settingsPageSpec),
})
