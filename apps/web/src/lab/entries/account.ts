// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { accountPageSpec } from "../../native/pages/settings/account"
import { type AccountAnswers, accountIslandFixturePage } from "../../native/pages/settings/account/fixtures"
import { NOW } from "../../native/pages/settings/account/fixture-account"
import { ACCOUNT_STATES } from "../../native/pages/settings/account/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/account?item=<state>`: the account page (Effect UI) inside the real shell, over the states
// its parity baselines are drawn from: each tab loaded, and the dialogs and drafts worth a look.

const ITEMS = [
	"profile-loaded",
	"profile-edited",
	"profile-delete-typed",
	"password-loaded",
	"password-mismatch",
	"emails-loaded",
	"emails-code",
	"passkeys-list",
	"passkeys-empty",
	"connections-linked",
	"sessions-list",
	"sessions-failed",
	"two-factor-off",
	"two-factor-on",
	"two-factor-scan",
	"two-factor-codes",
	"email-preferences-on",
	"email-preferences-edited",
	"email-preferences-failed",
	"profile-loading",
] as const

const answersOf = (item: (typeof ITEMS)[number]): AccountAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(ACCOUNT_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): AccountAnswers => ({ tab: "profile" }),
	)

export const lab = nativeShellLab("Account", {
	path: "/lab/account",
	items: ITEMS,
	route: AppRoute.Account({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("Account", accountIslandFixturePage(answers, NOW), {
			...accountPageSpec,
			props: (_route, envelope) => ({ search: { tab: answers.tab }, ...envelope }),
		})
	},
})
