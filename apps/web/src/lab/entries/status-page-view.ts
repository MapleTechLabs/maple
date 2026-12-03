// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr, Effect, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { statusPageViewSpec } from "../../native/pages/status-pages/viewer"
import { viewerIslandFixturePage } from "../../native/pages/status-pages/viewer/fixtures"
import { VIEWER_PAGE_ID, VIEWER_STATES, type ViewerCase } from "../../native/pages/status-pages/viewer-states"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/status-page-view?item=<state>`: the status page viewer (Effect UI) inside the real shell, one
// state at a time, over the fixtures its parity test holds to the Foldkit baselines.

const ITEMS = [
	"public",
	"password",
	"internal",
	"all-clear",
	"outage",
	"maintenance",
	"mobile",
	"auto-light",
	"auto-dark",
	"loading",
	"bad-id",
	"not-found",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const caseOf = (item: Item): ViewerCase =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(VIEWER_STATES, ([name]) => name === item),
			([, c]) => c,
		),
		(): ViewerCase => ({}),
	)

const labPage = (item: Item) => {
	const c = caseOf(item)
	const answer =
		c.answer === undefined
			? null
			: "ok" in c.answer
				? Effect.succeed(c.answer.ok)
				: Effect.fail(c.answer.failed)
	return defineNativePage(
		"StatusPageView",
		viewerIslandFixturePage(answer, {
			...(c.state !== undefined && { previewState: c.state }),
			...(c.width !== undefined && { previewWidth: c.width }),
			...(c.scheme !== undefined && { previewScheme: c.scheme }),
		}),
		{
			...statusPageViewSpec,
			props: (_route, envelope) => ({ pageId: c.rawPageId ?? VIEWER_PAGE_ID, ...envelope }),
		},
	)
}

export const lab = nativeShellLab("Status page preview", {
	path: "/lab/status-page-view",
	items: ITEMS,
	route: AppRoute.StatusPageView({ pageId: VIEWER_PAGE_ID }),
	orgId: "org_lab_status_page_view",
	page: (item) => labPage(item),
})
