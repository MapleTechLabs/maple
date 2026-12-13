// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { settingsPageSpec } from "../../pages/code-review/settings"
import { settingsIslandFixturePage } from "../../pages/code-review/settings/fixtures"
import { SETTINGS_STATES, type SettingsAnswers } from "../../pages/code-review/settings/states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/code-review-opportunity?item=<state>`: the Code Review Settings tab (Effect UI) inside the
// real shell with repositories that open pull requests unreviewed: the card, with no card on file,
// saving, failed, as a member, and the list without any.

const ITEMS = [
	"opportunity",
	"opportunity-trial",
	"opportunity-saving",
	"opportunity-failed",
	"opportunity-member",
	"loaded",
	"not-connected",
] as const

const answersOf = (item: (typeof ITEMS)[number]): SettingsAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(SETTINGS_STATES, ([name]) => name === item),
			([, answers]) => answers,
		),
		(): SettingsAnswers => ({}),
	)

export const lab = nativeShellLab("Code review opportunity", {
	path: "/lab/code-review-opportunity",
	items: ITEMS,
	route: AppRoute.CodeReviewSettings(),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage("CodeReviewSettings", settingsIslandFixturePage(answers), {
			...settingsPageSpec,
			props: (_route, envelope) => ({
				...envelope,
				context: {
					...envelope.context,
					aiCardGate: answers.aiCardGate ?? envelope.context.aiCardGate,
				},
			}),
		})
	},
})
