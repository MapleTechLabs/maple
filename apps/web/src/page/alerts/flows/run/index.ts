import { definePage } from "../../../contract"
import { flowsHref } from "../shared/data"
import { Message, Model } from "./model"
import { init, update } from "./update"
import { view } from "./view"

/** `/alerts/flows/runs/:runId`: one flow run. */
export const page = definePage(
	"AlertFlowRun",
	{ Model, Message },
	{
		routes: ["AlertFlowRun"],
		key: (route) => route.runId,
		init,
		update,
		view,
		breadcrumbs: (model) => [
			{ label: "Alerts", href: "/alerts" },
			{ label: "Flows", href: flowsHref() },
			{ label: model.flow?.name ?? "Run" },
		],
	},
)
