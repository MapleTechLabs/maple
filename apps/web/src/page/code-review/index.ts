import { Submodel } from "foldkit"
import { definePage, type PageViewInputs } from "../contract"
import { view as ciView } from "./ci/view"
import { view as settingsView } from "./settings/view"
import { view as teamView } from "./team/view"
import { Message, Model } from "./tabs"
import { breadcrumbs, contextChanged, init, routeChanged, update } from "./tabs-update"

/** The active tab's view, under a boundary per tab. */
const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) => {
	const { tab } = model
	switch (tab._tag) {
		case "Ci":
			return h.submodel({
				slotId: "code-review-ci",
				model: tab.model,
				view: ciView,
				viewInputs: inputs,
				toParentMessage: (message) => Message.GotCiMessage({ message }),
			})
		case "Team":
			return h.submodel({
				slotId: "code-review-team",
				model: tab.model,
				view: teamView,
				viewInputs: inputs,
				toParentMessage: (message) => Message.GotTeamMessage({ message }),
			})
		case "Settings":
			return h.submodel({
				slotId: "code-review-settings",
				model: tab.model,
				view: settingsView,
				viewInputs: inputs,
				toParentMessage: (message) => Message.GotSettingsMessage({ message }),
			})
	}
})

/**
 * The `/code-review` tabs still on Foldkit (CI, Team, Settings; Analytics, Pull requests and Issues
 * are native, `native/pages/code-review/*`) as one instance per
 * org: a tab change keeps the instance, so what one tab read serves the next. Filters and windows
 * are search params; each tab's own update handles them.
 */
export const page = definePage(
	"CodeReview",
	{ Model, Message },
	{
		routes: ["CodeReviewCi", "CodeReviewTeam", "CodeReviewSettings"],
		key: () => "code-review",
		init,
		update,
		routeChanged,
		contextChanged,
		view,
		breadcrumbs,
	},
)
