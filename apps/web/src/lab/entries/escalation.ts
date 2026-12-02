// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { stateOf } from "../../native/pages/alerts/hub/states"
import { hubNativeLab } from "../hub-native-lab"

// `/lab/escalation?item=`: the Routing section's escalation chains (Effect UI), listed and empty. The
// chain editor is `/lab/escalation-editor`.

export const lab = hubNativeLab("Escalation chains", {
	path: "/lab/escalation",
	items: [
		["chains", stateOf("routing")],
		["chains-empty", { ...stateOf("routing"), chains: { ok: [] } }],
		["chains-member", stateOf("routing-member")],
		["delete-chain", stateOf("dialog-delete-chain")],
		["delete-chain-in-use", stateOf("dialog-delete-chain-in-use")],
	],
})

