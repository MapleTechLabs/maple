import { definePage } from "../../../contract"
import { Message, Model } from "./model"
import { init, update } from "./update"
import { view } from "./view"

/** `/alerts/flows`: the org's alert flows. */
export const page = definePage(
	"AlertFlows",
	{ Model, Message },
	{
		routes: ["AlertFlows"],
		init,
		update,
		view,
		breadcrumbs: () => [{ label: "Alerts", href: "/alerts" }, { label: "Flows" }],
	},
)
