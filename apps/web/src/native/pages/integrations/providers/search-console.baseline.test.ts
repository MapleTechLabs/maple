// Baselines: the Foldkit Search Console card's HTML per state (the card under the header), written while it still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { Result } from "effect"
import { describe, expect, it } from "vitest"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { SearchConsoleMessage } from "../../../../page/integrations/search-console"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll, withDetailState } from "../detail/foldkit-model"
import { SEARCH_CONSOLE_STATES, type SearchConsoleCase } from "./search-console-states"

const gsc = (message: SearchConsoleMessage) => Message.GotSearchConsoleMessage({ message })

/** Google's list answered under the key its read went out with, then the picker's draft. */
const afterStatus = (model: Model, c: SearchConsoleCase): ReadonlyArray<Message> => [
	...(c.sites === undefined
		? []
		: [
				gsc(
					SearchConsoleMessage.CompletedLoadSites({
						key: model.searchConsoleCard.sites.key ?? "",
						result: "ok" in c.sites ? Result.succeed(c.sites.ok) : Result.fail(c.sites.failed),
					}),
				),
			]),
	...(c.draft === undefined
		? []
		: [gsc(SearchConsoleMessage.ToggledSite({ siteUrl: "https://blog.acme.dev/" }))]),
	...(c.draft === "saving" ? [gsc(SearchConsoleMessage.ClickedSave())] : []),
]

const modelOf = (c: SearchConsoleCase) => {
	const entered = foldkitModelOf({
		integration: "google-search-console",
		statuses: c.status === undefined ? {} : { searchConsole: c.status },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	return withDetailState(sendAll(entered, afterStatus(entered, c)), {
		...(c.isConnecting === true && { attempt: "google-search-console" as const }),
		...(c.dialog !== undefined && { dialog: c.dialog }),
	})
}

describe("Search Console card baselines", () => {
	it.each(SEARCH_CONSOLE_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>(
			(h) => cardView(h, modelOf(c), "google-search-console", "UTC")[0] ?? h.empty,
		)
		await expect(html).toMatchFileSnapshot(`__parity__/search-console-${name}.html`)
	})
})
