import { definePage } from "../../contract"
import { breadcrumbsOf } from "../kit/layout"
import { Message, Model } from "./model"
import { subscriptions } from "./subscription"
import { initFor, update } from "./update"
import { view } from "./view"

/** `/security/secrets`: credentials gitleaks found in the connected repositories' history. */
export const page = definePage(
	"SecuritySecrets",
	{ Model, Message },
	{
		routes: ["SecuritySecrets"],
		key: () => "security-secrets",
		init: (_route, context) => initFor("secret", context),
		update,
		view,
		subscriptions,
		breadcrumbs: () => breadcrumbsOf("secrets"),
	},
)
