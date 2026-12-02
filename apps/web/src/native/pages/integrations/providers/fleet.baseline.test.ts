// Baselines: the Foldkit Fleet card's HTML per state (the card under the header), written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import * as Field from "@maple/views/ui/field"
import { Array as Arr } from "effect"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { Effect } from "effect"
import { beforeAll, describe, expect, it } from "vitest"
import { FleetMessage } from "../../../../page/integrations/fleet/fleet"
import { Message } from "../../../../page/integrations/message"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, withDetailState } from "../detail/foldkit-model"
import { FLEET_ERROR, FLEET_STATES, FLEET_TOKEN, FLEET_URL, type FleetCase } from "./fleet-states"

const fleet = (message: FleetMessage) => Message.GotFleetMessage({ message })
const typedUrl = fleet(
	FleetMessage.GotUrlMessage({ message: Field.Message.ChangedValue({ value: FLEET_URL }) }),
)
const typedToken = fleet(
	FleetMessage.GotTokenMessage({ message: Field.Message.ChangedValue({ value: FLEET_TOKEN }) }),
)

const messagesOf = (c: FleetCase): ReadonlyArray<Message> =>
	Arr.flatten([
		c.isReplacing === true ? [fleet(FleetMessage.ClickedReplaceToken())] : [],
		c.typed === undefined ? [] : c.typed === "url" ? [typedUrl] : [typedUrl, typedToken],
		c.submit === undefined
			? []
			: c.submit === "pending"
				? [fleet(FleetMessage.SubmittedConnect())]
				: [
						fleet(FleetMessage.SubmittedConnect()),
						fleet(FleetMessage.FailedConnect({ error: FLEET_ERROR })),
					],
	])

const modelOf = (c: FleetCase) =>
	withDetailState(
		foldkitModelOf({
			integration: "fleet",
			statuses: c.status === undefined ? {} : { fleet: c.status },
			...(c.grants !== undefined && { grants: c.grants }),
			after: messagesOf(c),
		}),
		c.dialog === undefined ? {} : { dialog: c.dialog },
	)

// The setup command is highlighted once the highlighter loads; both renders wait for it, so a
// state never depends on how far its lazy load got.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("Fleet card baselines", () => {
	it.each(FLEET_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) => cardView(h, modelOf(c), "fleet", "UTC")[0] ?? h.empty)
		await expect(html).toMatchFileSnapshot(`__parity__/fleet-${name}.html`)
	})
})
