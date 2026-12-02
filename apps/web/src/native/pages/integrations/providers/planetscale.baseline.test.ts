// Baselines: the Foldkit PlanetScale card's HTML per state (the card under the header, the Edit data
// dialog included), written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import * as FoldkitField from "@maple/views/ui/field"
import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { PlanetscaleMessage } from "../../../../page/infra-integrations/planetscale/integration/planetscale"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll, withDetailState } from "../detail/foldkit-model"
import { EXPIRED_WATCH_START, PLANETSCALE_STATES, type PlanetscaleCase } from "./planetscale-states"

const ps = (message: PlanetscaleMessage) => Message.GotPlanetscaleMessage({ message })

const pickerMessages = (c: PlanetscaleCase): ReadonlyArray<Message> => [
	...(c.isFeatureSaving === true
		? [ps(PlanetscaleMessage.ToggledFeature({ flag: "metricsEnabled" }))]
		: []),
	...(c.picker === undefined ? [] : [ps(PlanetscaleMessage.ClickedChangeOrganization())]),
]

/** The organizations' answer, under the key the card's read went out with. */
const organizationsAnswer = (model: Model, c: PlanetscaleCase): ReadonlyArray<Message> => {
	const answer = c.picker?.organizations
	return answer === undefined
		? []
		: [
				ps(
					PlanetscaleMessage.CompletedFetchOrganizations({
						key: model.planetscaleCard.organizations.key ?? "",
						result: "ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed),
					}),
				),
			]
}

/** Typed globs, the dialog settled open (no opening transition frame), the expired watch. */
const settled = (model: Model, c: PlanetscaleCase): Model => {
	const card = model.planetscaleCard
	return {
		...model,
		planetscaleCard: {
			...card,
			...(c.picker?.include !== undefined && { includeBranches: FoldkitField.init(c.picker.include) }),
			...(c.picker?.exclude !== undefined && { excludeBranches: FoldkitField.init(c.picker.exclude) }),
			...(c.picker !== undefined && {
				pickerDialog: FoldkitDialog.init("planetscale-org-picker", "dialog", { isOpen: true }),
			}),
			...(c.isWatchExpired === true && { watchStartedAt: EXPIRED_WATCH_START }),
		},
	}
}

export const planetscaleFoldkitModelOf = (c: PlanetscaleCase): Model => {
	const entered = foldkitModelOf({
		integration: "planetscale",
		statuses: {
			...(c.status !== undefined && { planetscale: c.status }),
			...(c.databases !== undefined && { planetscaleDatabases: c.databases }),
		},
		...(c.grants !== undefined && { grants: c.grants }),
	})
	const acted = sendAll(entered, pickerMessages(c))
	const answered = settled(sendAll(acted, organizationsAnswer(acted, c)), c)
	const saving =
		c.picker?.isSaving === true
			? sendAll(answered, [ps(PlanetscaleMessage.SubmittedOrganization())])
			: answered
	return withDetailState(saving, {
		...(c.isStarting !== undefined && { isStarting: c.isStarting }),
		...(c.dialog !== undefined && { dialog: c.dialog }),
	})
}

describe("PlanetScale card baselines", () => {
	it.each(PLANETSCALE_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>(
			(h) => cardView(h, planetscaleFoldkitModelOf(c), "planetscale", "UTC")[0] ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/planetscale-${name}.html`)
	})
})
