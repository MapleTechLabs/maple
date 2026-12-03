// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { integrationsHubPageSpec } from "../../native/pages/integrations"
import { awsLabItem, detailIslandFixturePage } from "../../native/pages/integrations/detail/detail-lab"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/aws-connection?item=<state>`: AWS's connected card (Effect UI) inside the real shell, around
// its modules (Cost, audit log, security) and the stack's setup, over its parity states. The connect
// flow's steps are `/lab/sources?item=aws-connect|aws-connected|aws-choose|aws-live`.

const ITEMS = [
	"modules",
	"modules-pending",
	"receiving",
	"pending",
	"pending-refused",
	"setup-cloudshell",
	"every-condition",
	"refused-first",
	"ingest-empty",
	"removed",
	"removed-only",
	"empty",
	"failed",
] as const

export const lab = nativeShellLab("AWS connection", {
	path: "/lab/aws-connection",
	items: ITEMS,
	route: AppRoute.Integrations({ search: {} }),
	orgId: "org_lab_aws",
	page: (item) =>
		defineNativePage("IntegrationDetail", detailIslandFixturePage(awsLabItem(item)), {
			...integrationsHubPageSpec,
			// The lab's URL is its own: the page opens on AWS whatever it says.
			props: (route, envelope) => ({ search: { ...route.search, integration: "aws" }, ...envelope }),
		}),
})
