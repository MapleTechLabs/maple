// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { integrationsHubPageSpec } from "../../native/pages/integrations"
import {
	DETAIL_LAB_ITEMS,
	type DetailLabItemName,
	detailIslandFixturePage,
} from "../../native/pages/integrations/detail/detail-lab"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/integrations?item=<state>`: one integration's page (Effect UI) inside the real shell, each
// provider connected, then a few failures, over the answers its card's parity baselines are drawn from.

const ITEMS = [
	"cloudflare",
	"prometheus",
	"warpstream",
	"planetscale",
	"gcp",
	"aws",
	"railway",
	"supabase",
	"vercel",
	"linear",
	"github",
	"search-console",
	"fleet",
	"chat",
	"aws-failed",
	"gcp-failing",
	"cloudflare-revoked",
	"planetscale-webhooks-failing",
	"fleet-auth-failed",
	"github-discovery-failed",
] as const satisfies ReadonlyArray<DetailLabItemName>

export const lab = nativeShellLab("Integration detail", {
	path: "/lab/integrations",
	items: ITEMS,
	route: AppRoute.Integrations({ search: {} }),
	orgId: "org_lab_integrations",
	page: (item) => {
		const fixture = DETAIL_LAB_ITEMS[item]
		return defineNativePage("IntegrationDetail", detailIslandFixturePage(fixture), {
			...integrationsHubPageSpec,
			// The lab's URL is its own: the page opens on the item's integration whatever it says.
			props: (route, envelope) => ({
				search: { ...route.search, integration: fixture.integration },
				...envelope,
			}),
		})
	},
})
