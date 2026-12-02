import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { fromString } from "./url"

describe("route url fromString", () => {
	it("splits a URL into the parts the route parser reads", () => {
		expect(fromString("https://app.maple.dev:8443/traces/abc?service=api&x=1#span")).toEqual(
			Option.some({
				protocol: "https:",
				host: "app.maple.dev",
				port: Option.some("8443"),
				pathname: "/traces/abc",
				search: Option.some("service=api&x=1"),
				hash: Option.some("span"),
			}),
		)
	})

	it("leaves out an absent port, query and hash, and keeps a root path", () => {
		expect(fromString("http://maple.test")).toEqual(
			Option.some({
				protocol: "http:",
				host: "maple.test",
				port: Option.none(),
				pathname: "/",
				search: Option.none(),
				hash: Option.none(),
			}),
		)
	})

	it("is None for a string that is not an absolute URL", () => {
		expect(fromString("/traces")).toEqual(Option.none())
		expect(fromString("not a url")).toEqual(Option.none())
	})
})
