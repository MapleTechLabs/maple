// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit error issue page drew before it was
// removed (`__parity__/<state>.html`, commit 910a67f2ca); the states are in `parity-states.ts`.
// One intended difference, rewritten into the baselines: the urgent priority square's fill is the
// `--priority-urgent` token, where the Foldkit mark wrote the same colour as a literal. The dialog
// baselines dropped `data-starting-style`: the Foldkit page drew its dialogs mid-entry, while a
// seeded Model mounts them open with no entry transition. Same open dialog.
import { describe, expect, it } from "vitest"
import { ISSUE_STATES, issueStateHtml } from "./parity-states"

describe("error issue page parity", () => {
	it.each(ISSUE_STATES)("draws %s", async (name, state) => {
		await expect(await issueStateHtml(state)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
