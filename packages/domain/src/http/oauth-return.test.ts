import { Option } from "effect"
import { expect, it } from "vitest"
import { decodeOAuthReturnHash, encodeOAuthReturnHash } from "./oauth-return"

it("OAuth return fragment", () => {
	{
		// carries a provider callback's query to the dashboard intact
		const query = "code=a%2Bb&state=s-1&installation_id=42"
		const decoded = decodeOAuthReturnHash(encodeOAuthReturnHash({ flow: "github", query }))
		expect
			.soft(Option.map(decoded, (request) => [request.flow, request.query]))
			.toEqual(Option.some(["github", query]))
	}
	{
		// keeps the chat connector beside the query
		const decoded = decodeOAuthReturnHash(
			encodeOAuthReturnHash({ flow: "chat_install", connector: "slack", query: "state=s" }),
		)
		expect.soft(Option.map(decoded, (request) => request.connector)).toEqual(Option.some("slack"))
	}

	// reads nothing from a fragment that is not a return
	expect.soft(Option.isNone(decodeOAuthReturnHash(""))).toBe(true)
	expect.soft(Option.isNone(decodeOAuthReturnHash("#section-2"))).toBe(true)
	expect.soft(Option.isNone(decodeOAuthReturnHash("#maple_oauth=not-a-flow&q=code%3D1"))).toBe(true)
})
