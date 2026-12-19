import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { clearAdClickCookies, readAdClick } from "./ad-click"

it("readAdClick", () => {
	// reads the click among other cookies
	expect
		.soft(readAdClick("a=1; maple_ad_click=gclid.Cj0K_x-9.1764000000000; b=2"))
		.toEqual(Option.some({ type: "gclid", id: "Cj0K_x-9", clickTime: 1_764_000_000_000 }))

	// ignores a missing, malformed or forged cookie
	expect.soft(readAdClick("a=1")).toEqual(Option.none())
	expect.soft(readAdClick("maple_ad_click=fbclid.abc.1")).toEqual(Option.none())
	expect.soft(readAdClick("maple_ad_click=gclid.a,b.1")).toEqual(Option.none())
	expect.soft(readAdClick("maple_ad_click=gclid.abc.soon")).toEqual(Option.none())
	expect.soft(readAdClick("x_maple_ad_click=gclid.abc.1")).toEqual(Option.none())
})

describe("clearAdClickCookies", () => {
	it("expires the shared maple.dev cookie as well as the host's own", () => {
		expect(clearAdClickCookies("app.maple.dev")).toEqual([
			"maple_ad_click=; Max-Age=0; Path=/",
			"maple_ad_click=; Max-Age=0; Path=/; Domain=maple.dev",
		])
		expect(clearAdClickCookies("web.localhost")).toEqual(["maple_ad_click=; Max-Age=0; Path=/"])
	})
})
