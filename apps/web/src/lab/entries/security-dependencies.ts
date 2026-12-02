// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { dependenciesPageSpec } from "../../native/pages/security/dependencies"
import {
	DEPENDENCIES_STATES,
	type DependenciesFixture,
	dependenciesIslandFixturePage,
} from "../../native/pages/security/dependencies/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-dependencies?item=<state>`: the Dependencies page (Effect UI) in the real shell,
// over the answers its parity baselines are drawn from.

const ITEMS = [
	"dependencies",
	"dependencies-finding",
	"dependencies-repository",
	"dependencies-advisories",
	"dependencies-repository-advisories",
	"dependencies-many",
	"dependencies-large",
	"dependencies-large-advisories",
	"dependencies-large-repository",
	"dependencies-repositories",
	"dependencies-clean",
	"dependencies-never-scanned",
	"dependencies-no-github",
	"dependencies-error",
	"dependencies-loading",
] as const

const LOADING: DependenciesFixture = { repositories: null, findings: null }

const fixtureOf = (item: string) => stateNamed(DEPENDENCIES_STATES, item, LOADING)

export const lab = nativeShellLab("Security dependencies", {
	path: "/lab/security-dependencies",
	items: ITEMS,
	route: (item) => AppRoute.SecurityDependencies({ search: fixtureOf(item).search ?? {} }),
	orgId: "org_lab",
	page: (item) =>
		defineNativePage("SecurityDependencies", dependenciesIslandFixturePage(fixtureOf(item)), {
			...dependenciesPageSpec,
			props: (route, envelope) => ({ ...securityLabEnvelope(envelope), search: route.search }),
		}),
})
