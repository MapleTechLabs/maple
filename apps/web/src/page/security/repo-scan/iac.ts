import { definePage } from "../../contract"
import { breadcrumbsOf } from "../kit/layout"
import { Message, Model } from "./model"
import { subscriptions } from "./subscription"
import { initFor, update } from "./update"
import { view } from "./view"

/** `/security/iac`: Trivy's misconfiguration checks on the connected repositories' infrastructure code. */
export const page = definePage(
	"SecurityIac",
	{ Model, Message },
	{
		routes: ["SecurityIac"],
		key: () => "security-iac",
		init: (_route, context) => initFor("misconfiguration", context),
		update,
		view,
		subscriptions,
		breadcrumbs: () => breadcrumbsOf("iac"),
	},
)
