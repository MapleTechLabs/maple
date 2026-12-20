import { describe, expect, it } from "vitest"
import { escapeAttribute, ogMetaAdditions, shareTokenFromPath } from "./share-links"

const meta = {
	title: "Checkout health",
	description: "Shared dashboard · 6 widgets",
	imagePath: "/share/og/abc.def.png",
}

it("shareTokenFromPath", () => {
	// reads the token out of a share path
	expect.soft(shareTokenFromPath("/share/mshare_abc123")).toBe("mshare_abc123")

	// stops at the first segment, so a suffixed path cannot smuggle one in
	expect.soft(shareTokenFromPath("/share/mshare_abc123/extra")).toBe("mshare_abc123")

	// never treats an image id as a token
	expect.soft(shareTokenFromPath("/share/og/abc.def.png")).toBeUndefined()

	// ignores everything that is not a share link
	expect.soft(shareTokenFromPath("/dashboards/d1")).toBeUndefined()
	expect.soft(shareTokenFromPath("/share/")).toBeUndefined()
	expect.soft(shareTokenFromPath("/")).toBeUndefined()

	// treats a token that will not decode as no token, not a thrown error
	expect.soft(shareTokenFromPath("/share/%")).toBeUndefined()
})

describe("ogMetaAdditions", () => {
	it("escapes a board name that would otherwise close the attribute", () => {
		const additions = ogMetaAdditions({ ...meta, title: `Checkout" /><script>alert(1)</script>` })

		expect(additions).not.toContain("<script>")
		expect(additions).toContain("&quot;")
	})
})

describe("escapeAttribute", () => {
	it("escapes ampersands before the entities it introduces", () => {
		expect(escapeAttribute(`a & "b" <c>`)).toBe("a &amp; &quot;b&quot; &lt;c&gt;")
	})
})
