// Baselines: the Foldkit Supabase card's HTML per state (the card under the header), written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { SupabaseMessage } from "../../../../page/infra-integrations/supabase/integration/supabase"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll, withDetailState } from "../detail/foldkit-model"
import { STOREFRONT_REF, SUPABASE_STATES, type SupabaseCase } from "./supabase-states"

const supabase = (message: SupabaseMessage) => Message.GotSupabaseMessage({ message })

const afterOf = (c: SupabaseCase): ReadonlyArray<Message> => [
	...(c.isSyncing === true ? [supabase(SupabaseMessage.ClickedSync())] : []),
	...(c.saving === "switch"
		? [supabase(SupabaseMessage.ToggledSwitch({ ref: STOREFRONT_REF, kind: "metrics", enabled: false }))]
		: c.saving === "feature"
			? [supabase(SupabaseMessage.ToggledFeature({ kind: "logs" }))]
			: []),
]

/** The metrics rows' answer, under the key the card's read went out with. */
const metricsAnswer = (model: Model, c: SupabaseCase): ReadonlyArray<Message> =>
	c.metrics === undefined
		? []
		: [
				supabase(
					SupabaseMessage.CompletedLoadMetrics({
						key: model.supabaseCard.metrics.key ?? "",
						result:
							"ok" in c.metrics ? Result.succeed(c.metrics.ok) : Result.fail(c.metrics.failed),
					}),
				),
			]

const modelOf = (c: SupabaseCase) => {
	const entered = foldkitModelOf({
		integration: "supabase",
		statuses: c.status === undefined ? {} : { supabase: c.status },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	const answered = sendAll(entered, [...metricsAnswer(entered, c), ...afterOf(c)])
	return withDetailState(answered, {
		...(c.isStarting !== undefined && { isStarting: c.isStarting }),
		...(c.dialog !== undefined && { dialog: c.dialog }),
	})
}

describe("Supabase card baselines", () => {
	it.each(SUPABASE_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>(
			(h) => cardView(h, modelOf(c), "supabase", "UTC")[0] ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/supabase-${name}.html`)
	})
})
