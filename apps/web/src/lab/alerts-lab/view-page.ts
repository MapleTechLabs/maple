import { buildAlertsLabFixture } from "../alerts-fixture"
import type { Html, HtmlBuilder } from "foldkit/html"
import { ResolveThemeColors } from "@maple/views/charts/theme-colors"
import { RULE_CHART_TOKENS } from "../../page/alerts/shared/rule-chart"
import { dashboardPage } from "../../page/kit/dashboard-page"
import { labShellView } from "../app-shell"
import { Message, type Model } from "./model"
import { hubSections } from "./view"

type H = HtmlBuilder<Message>

const pageBody = (h: H, model: Model): Html => {
	const fixture = buildAlertsLabFixture(model.nowMs)
	return h.div(
		[h.Class("contents"), h.OnMount(ResolveThemeColors({ tokens: RULE_CHART_TOKENS }))],
		[
			dashboardPage(h, {}, [
				h.div(
					[h.Class("space-y-12")],
					[
						h.submodel({
							slotId: "alerts-lab-hub",
							model: model.hub,
							view: hubSections,
							viewInputs: {
								fixture,
								status: model.status,
								timeZone: model.timeZone,
								nowMs: model.nowMs,
							},
							toParentMessage: (message) => Message.GotHubMessage({ message }),
						}),
					],
				),
			]),
		],
	)
}

/** The real shell around the lab page. */
export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	h.div(
		[h.Id("app")],
		labShellView(h, model.shell, (message) => Message.GotShellMessage({ message }), {
			currentPath: "/lab/alerts",
			breadcrumbs: [{ label: "Lab" }, { label: "Alerts" }],
			page: () => pageBody(h, model),
		}),
	)
