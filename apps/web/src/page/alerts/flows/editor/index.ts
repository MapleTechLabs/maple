import { definePage } from "../../../contract"
import { flowsHref } from "../shared/data"
import { Message, Model } from "./model"
import { subscriptions } from "./subscription"
import { init, update } from "./update"
import { flowTitle, view } from "./view"

/** `/alerts/flows/new` and `/alerts/flows/:flowId`: one instance per flow, or the new one. */
export const page = definePage(
	"AlertFlowEditor",
	{ Model, Message },
	{
		routes: ["AlertFlowNew", "AlertFlow"],
		key: (route) =>
			route._tag === "AlertFlow"
				? route.flowId
				: `new:${route.search.template ?? ""}:${route.search.fromRule ?? ""}`,
		init,
		update,
		view,
		subscriptions,
		breadcrumbs: (model) => [
			{ label: "Alerts", href: "/alerts" },
			{ label: "Flows", href: flowsHref() },
			{ label: flowTitle(model) },
		],
	},
)
