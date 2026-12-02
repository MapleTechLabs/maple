// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Array as Arr } from "effect"
import { editorCaseOf, editorLabPage, editorLabRoute } from "../../native/pages/status-pages/editor/lab"
import { EDITOR_STATES } from "../../native/pages/status-pages/editor-states"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/status-pages?item=<state>`: the status page editor (Effect UI) inside the real shell, one state
// at a time, over the fixtures its parity test holds to the Foldkit baselines. Writes stay unanswered.

const ITEMS: readonly [string, ...ReadonlyArray<string>] = [
	"page",
	...Arr.filter(
		Arr.map(EDITOR_STATES, ([name]) => name),
		(name) => name !== "page",
	),
]

const ORG = "org_lab_status_pages"

export const lab = nativeShellLab("Status pages", {
	path: "/lab/status-pages",
	items: ITEMS,
	route: editorLabRoute(editorCaseOf("page")),
	orgId: ORG,
	page: (item) => editorLabPage(ORG, editorCaseOf(item)),
})
