// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The top bar's Connect popover, held to what the Foldkit shell draws (`shell/connect-panel-view`) for
// each state of its key and overview reads: `__parity__/connect-<state>.html`.
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitPopover from "@maple/views/ui/popover"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../shell/connect-panel"
import * as FoldkitView from "../../shell/connect-panel-view"
import { type ConnectBody, CONNECT_STATES } from "./connect-panel-fixtures"

const foldkitModel = (body: ConnectBody | null): Foldkit.Model => ({
	...Foldkit.init(),
	popover: FoldkitPopover.init(Foldkit.POPOVER_ID, { align: "end", isOpen: body !== null }),
	...(body === null
		? {}
		: {
				orgId: "org_1",
				keys: body.keys,
				services: body.services,
				isOverviewFailed: body.isOverviewFailed,
				isPublicKeyVisible: body.isPublicKeyVisible,
				isPrivateKeyVisible: body.isPrivateKeyVisible,
			}),
})

const foldkit = (body: ConnectBody | null) =>
	foldkitHtml<Foldkit.Message>((h) =>
		h.submodel({
			slotId: "shell-connect",
			model: foldkitModel(body),
			view: FoldkitView.view,
			toParentMessage: (message) => message,
		}),
	)

describe("connect panel parity", () => {
	Arr.forEach(CONNECT_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state.body)).toMatchFileSnapshot(
				`__parity__/connect-${state.name}.html`,
			)
		})
	})
})
