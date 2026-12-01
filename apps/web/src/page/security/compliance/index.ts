import { definePage } from "../../contract"
import { breadcrumbsOf } from "../kit/layout"
import { Message, Model } from "./model"
import { init, routeChanged, update } from "./update"
import { view } from "./view"

/** `/security/compliance`: SOC 2, ISO 27001 and CIS AWS controls read against the findings, in the Security frame. */
export const page = definePage(
	"SecurityCompliance",
	{ Model, Message },
	{
		routes: ["SecurityCompliance"],
		key: () => "security-compliance",
		init,
		update,
		routeChanged,
		view,
		breadcrumbs: () => breadcrumbsOf("compliance"),
	},
)
