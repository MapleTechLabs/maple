import { definePage } from "../../contract"
import { breadcrumbsOf } from "../kit/layout"
import { Message, Model } from "./model"
import { subscriptions } from "./subscription"
import { init, routeChanged, update } from "./update"
import { view } from "./view"

/** `/security/findings`: every Security source's findings on one list, worst first, in the Security frame. */
export const page = definePage(
	"SecurityFindings",
	{ Model, Message },
	{
		routes: ["SecurityFindings"],
		key: () => "security-findings",
		init,
		update,
		routeChanged,
		view,
		subscriptions,
		breadcrumbs: () => breadcrumbsOf("findings"),
	},
)
