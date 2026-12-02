// Baselines: the Foldkit Linear card's HTML per state (the card under the header), written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { LinearMessage } from "../../../../page/integrations/linear"
import { Message } from "../../../../page/integrations/message"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, withDetailState } from "../detail/foldkit-model"
import { LINEAR_STATES, type LinearCase, SAVE_ERROR } from "./linear-states"
import { toLoadFailure } from "@maple/views/data/load-failure"

const toggled = Message.GotLinearMessage({
	message: LinearMessage.ToggledFeature({ flag: "reopenIssuesEnabled" }),
})
const failedSave = Message.GotLinearMessage({
	message: LinearMessage.CompletedFeatures({ failure: toLoadFailure(new Error(SAVE_ERROR)) }),
})

const modelOf = (c: LinearCase) =>
	withDetailState(
		foldkitModelOf({
			integration: "linear",
			statuses: c.status === undefined ? {} : { linear: c.status },
			...(c.grants !== undefined && { grants: c.grants }),
			after: c.save === undefined ? [] : c.save === "saving" ? [toggled] : [toggled, failedSave],
		}),
		{
			...(c.isStarting !== undefined && { isStarting: c.isStarting }),
			...(c.dialog !== undefined && { dialog: c.dialog }),
		},
	)

describe("Linear card baselines", () => {
	it.each(LINEAR_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) => cardView(h, modelOf(c), "linear", "UTC")[0] ?? h.empty)
		await expect(html).toMatchFileSnapshot(`__parity__/linear-${name}.html`)
	})
})
