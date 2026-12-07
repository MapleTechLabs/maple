// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { statusPagesListSpec } from "../../native/pages/status-pages/list"
import { listIslandFixturePage, pagesOf, seedOf } from "../../native/pages/status-pages/list/fixtures"
import { ENGINEER, type ListCase, LIST_STATES } from "../../native/pages/status-pages/list-states"
import { pageId } from "../../native/model/status-pages/shared/test-pages"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { LAB_PAGES } from "../status-pages-fixture"

// `/lab/status-pages-list?item=<state>`: the status pages list (Effect UI) inside the real shell, one
// state at a time, over the fixtures its parity test holds to the Foldkit baselines; `favicons` is
// the lab's own pages with uploaded favicons.

const ITEMS = [
	"pages",
	"pages-member",
	"favicons",
	"empty",
	"empty-member",
	"no-org-key",
	"delete-open",
	"delete-pending",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const caseOf = (item: Item): ListCase =>
	item === "favicons"
		? { answer: { ok: LAB_PAGES } }
		: Option.getOrElse(
				Option.map(
					Arr.findFirst(LIST_STATES, ([name]) => name === item),
					([, c]) => c,
				),
				(): ListCase => ({}),
			)

const labPage = (item: Item) => {
	const c = caseOf(item)
	return defineNativePage(
		"StatusPages",
		listIslandFixturePage(pagesOf(c), c.grants ?? ENGINEER, seedOf(c, pageId(1))),
		{
			...statusPagesListSpec,
			props: (_route, envelope) => ({
				...envelope,
				context: { ...envelope.context, requiresSession: true },
			}),
		},
	)
}

export const lab = nativeShellLab("Status pages list", {
	path: "/lab/status-pages-list",
	items: ITEMS,
	route: AppRoute.StatusPages(),
	orgId: "org_lab_status_pages_list",
	page: (item) => labPage(item),
})
