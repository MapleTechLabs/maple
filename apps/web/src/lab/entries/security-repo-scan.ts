// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, String as Str } from "effect"
import { defineNativePage } from "../../native/island"
import { iacPageSpec, secretsPageSpec } from "../../native/pages/security/repo-scan"
import {
	REPO_SCAN_FIXTURES,
	repoScanFixture,
	repoScanFixtureProps,
	repoScanIslandFixturePage,
} from "../../native/pages/security/repo-scan/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-repo-scan?item=<kind>-<state>`: the Secrets and Infrastructure as code pages
// (Effect UI) in the real shell, over the answers their parity baselines are drawn from. The
// fixtures' clock is pinned to their own time, so relative times read as the baselines do.

const ITEMS = Arr.map(REPO_SCAN_FIXTURES, ([name]) => name)
const [FIRST = "secret-populated", ...REST] = ITEMS

const isSecret = (item: string) => Str.startsWith("secret-")(item)

export const lab = nativeShellLab("Security repository scans", {
	path: "/lab/security-repo-scan",
	items: [FIRST, ...REST],
	route: (item) => (isSecret(item) ? AppRoute.SecuritySecrets() : AppRoute.SecurityIac()),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(REPO_SCAN_FIXTURES, item, repoScanFixture("secret", "populated"))
		// One lab page for both routes: the fixture's kind decides which the page draws.
		return defineNativePage("SecuritySecrets", repoScanIslandFixturePage(fixture), {
			routes: ["SecuritySecrets", "SecurityIac"],
			key: () => `security-repo-scan-${item}`,
			propsSchema: secretsPageSpec.propsSchema,
			breadcrumbs: (isSecret(item) ? secretsPageSpec : iacPageSpec).breadcrumbs,
			props: (_route, envelope) => repoScanFixtureProps(securityLabEnvelope(envelope), fixture),
		})
	},
})
