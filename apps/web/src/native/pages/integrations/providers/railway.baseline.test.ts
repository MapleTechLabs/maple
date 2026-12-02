// Baselines: the Foldkit Railway card's HTML per state (the card under the header), written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import * as Field from "@maple/views/ui/field"
import { describe, expect, it } from "vitest"
import { RailwayMessage } from "../../../../page/infra-integrations/railway/integration/railway"
import { Message } from "../../../../page/integrations/message"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, withDetailState } from "../detail/foldkit-model"
import { RAILWAY_REFUSAL, RAILWAY_STATES, RAILWAY_TOKEN, type RailwayCase } from "./railway-states"

const railway = (message: RailwayMessage) => Message.GotRailwayMessage({ message })

const afterOf = (c: RailwayCase): ReadonlyArray<Message> => [
	...(c.isRotating === true ? [railway(RailwayMessage.ClickedRotate())] : []),
	...(c.typed === undefined
		? []
		: [
				railway(
					RailwayMessage.GotTokenMessage({
						message: Field.Message.ChangedValue({
							value: c.typed === "valid" ? RAILWAY_TOKEN : "rw_1",
						}),
					}),
				),
			]),
	...(c.submit === undefined ? [] : [railway(RailwayMessage.SubmittedToken())]),
	...(c.submit === "refused" ? [railway(RailwayMessage.FailedConnect({ error: RAILWAY_REFUSAL }))] : []),
	...(c.isSyncing === true ? [railway(RailwayMessage.ClickedSync())] : []),
]

const modelOf = (c: RailwayCase) =>
	withDetailState(
		foldkitModelOf({
			integration: "railway",
			statuses: c.status === undefined ? {} : { railway: c.status },
			after: afterOf(c),
		}),
		c.dialog === undefined ? {} : { dialog: c.dialog },
	)

describe("Railway card baselines", () => {
	it.each(RAILWAY_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>(
			(h) => cardView(h, modelOf(c), "railway", "UTC")[0] ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/railway-${name}.html`)
	})
})
