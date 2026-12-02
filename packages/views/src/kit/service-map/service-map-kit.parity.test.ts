import { effectUiHtml, foldkitHtml } from "../../parity/render"
import { serviceMapLoading } from "../../service-map/map/loading"
import { describe, expect, it } from "vitest"
import { ServiceMapLoading } from "./MapLoading"

describe("service map kit parity", () => {
	it("draws the loading skeleton as the Foldkit one", async () => {
		expect(await effectUiHtml((h) => ServiceMapLoading(h))).toBe(
			await foldkitHtml((h) => serviceMapLoading(h)),
		)
	})
})
