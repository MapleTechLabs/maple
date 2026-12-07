// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/integrations?integration=<id>` draws the native card for every page the catalog links to: a
// provider or chat connector added without its card fails here, not on a blank detail page.
import { Array as Arr, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import { CATALOG, type IntegrationId } from "../../../model/integrations/catalog"
import { PROVIDERS } from "../../../model/kit/providers"
import { moduleIdOf, PROVIDER_CARDS } from "./provider-cards"

const hasCard = (id: IntegrationId): boolean => moduleIdOf(id) in PROVIDER_CARDS
const missing = (ids: ReadonlyArray<IntegrationId>) => Arr.filter(ids, (id) => !hasCard(id))

describe("provider cards", () => {
	it("has a native card for every catalog entry", () => {
		expect(missing(Arr.map(CATALOG, (entry) => entry.id))).toEqual([])
	})

	it("has a native card for every provider, listed in the hub or not", () => {
		expect(missing(Rec.keys(PROVIDERS))).toEqual([])
	})

	it("mounts any chat connector through the chat card", () => {
		expect(hasCard("chat-some-new-connector")).toBe(true)
	})
})
