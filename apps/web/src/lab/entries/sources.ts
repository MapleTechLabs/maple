// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../island"
import { connectPageSpec } from "../../pages/sources/connect"
import { connectIslandFixturePage } from "../../pages/sources/connect/connect-fixtures"
import { CONNECT_STATES, type ConnectCase } from "../../pages/sources/connect/connect-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/sources?item=<state>`: the connect page (Effect UI) inside the real shell, over the answers its
// parity baselines are drawn from: the picker, a push source's form and token, a member, and each
// data integration's steps (`<integration>-connect|connected|choose|live`). The drawer's states stay
// with onboarding's quick start. The list is `/lab/sources-list`, one source `/lab/source-detail`.

const PAGE_STATES = Arr.filter(CONNECT_STATES, ([, c]) => c.host !== "drawer")

const ITEMS = Arr.map(PAGE_STATES, ([name]) => name)

const caseOf = (item: string): ConnectCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(PAGE_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): ConnectCase => ({}),
	)

export const lab = nativeShellLab("Sources", {
	path: "/lab/sources",
	items: ["picker", ...Arr.filter(ITEMS, (name) => name !== "picker")],
	route: AppRoute.SourcesNew({ search: {} }),
	orgId: "org_lab_sources",
	page: (item) => {
		const c = caseOf(item)
		return defineNativePage("SourcesNew", connectIslandFixturePage(c), {
			...connectPageSpec,
			// The lab's URL is its own: the page opens on the item's step whatever it says.
			props: (_route, envelope) => ({
				search: {
					...Option.match(Option.fromUndefinedOr(c.platform), {
						onNone: () => undefined,
						onSome: (platform) => ({ platform }),
					}),
					...Option.match(Option.fromUndefinedOr(c.integration), {
						onNone: () => undefined,
						onSome: (integration) => ({ integration }),
					}),
				},
				...envelope,
				// The grants come from the session, as with Clerk.
				context: { ...envelope.context, requiresSession: c.grants !== undefined },
			}),
		})
	},
})
