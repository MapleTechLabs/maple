// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { editorCaseOf, editorLabPage, editorLabRoute } from "../../native/pages/status-pages/editor/lab"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/status-page-settings?item=<state>`: the status page editor's Basic settings (Who can view under
// the custom domain) and Appearance (logo and favicon uploads, colour pickers), in the real shell.

/** Each item and the editor state it shows. */
const STATES = {
	public: "basic",
	password: "basic-password",
	"set-password": "basic-set-password",
	internal: "basic-internal",
	member: "basic-member",
	"domain-pending": "basic-domain-pending",
	appearance: "appearance",
	"appearance-dark": "appearance-dark",
	"appearance-empty": "appearance-empty",
} as const

type Item = keyof typeof STATES

const ITEMS: readonly [Item, ...ReadonlyArray<Item>] = [
	"public",
	"password",
	"set-password",
	"internal",
	"member",
	"domain-pending",
	"appearance",
	"appearance-dark",
	"appearance-empty",
]

const ORG = "org_lab_status_page_settings"

export const lab = nativeShellLab("Status page settings", {
	path: "/lab/status-page-settings",
	items: ITEMS,
	route: editorLabRoute(editorCaseOf("basic")),
	orgId: ORG,
	page: (item) => editorLabPage(ORG, editorCaseOf(STATES[item])),
})
