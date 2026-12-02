import { Submodel } from "foldkit"
import { definePage, type PageViewInputs } from "../contract"
import { view as ciView } from "./ci/view"
import { Message, Model } from "./tabs"
import { breadcrumbs, contextChanged, init, routeChanged, update } from "./tabs-update"

/** The CI tab's view, under its own boundary. */
const view = Submodel.defineView<Model, Message, PageViewInputs>((model, inputs, h) =>
	h.submodel({
		slotId: "code-review-ci",
		model: model.tab.model,
		view: ciView,
		viewInputs: inputs,
		toParentMessage: (message) => Message.GotCiMessage({ message }),
	}),
)

/**
 * The `/code-review/ci` tab, the last Code Review tab still on Foldkit (Analytics, Pull requests,
 * Issues, Team and Settings are native, `native/pages/code-review/*`). Filters and windows are
 * search params; the tab's own update handles them.
 */
export const page = definePage(
	"CodeReview",
	{ Model, Message },
	{
		routes: ["CodeReviewCi"],
		key: () => "code-review",
		init,
		update,
		routeChanged,
		contextChanged,
		view,
		breadcrumbs,
	},
)
