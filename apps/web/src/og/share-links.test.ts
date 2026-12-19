import { describe, expect, it } from "vitest"
import { escapeAttribute, ogMetaAdditions, shareTokenFromPath } from "./share-links"

const meta = {
	title: "Checkout health",
	description: "Shared dashboard · 6 widgets",
	imagePath: "/share/og/abc.def.png",
}

describe("shareTokenFromPath", () => {
	it("reads the token out of a share path", () => {
		expect(shareTokenFromPath("/share/mshare_abc123")).toBe("mshare_abc123")
	})

	it("stops at the first segment, so a suffixed path cannot smuggle one in", () => {
		expect(shareTokenFromPath("/share/mshare_abc123/extra")).toBe("mshare_abc123")
	})

	it("never treats an image id as a token", () => {
		expect(shareTokenFromPath("/share/og/abc.def.png")).toBeUndefined()
	})

	it("ignores everything that is not a share link", () => {
		expect(shareTokenFromPath("/dashboards/d1")).toBeUndefined()
		expect(shareTokenFromPath("/share/")).toBeUndefined()
		expect(shareTokenFromPath("/")).toBeUndefined()
	})

	it("treats a token that will not decode as no token, not a thrown error", () => {
		expect(shareTokenFromPath("/share/%")).toBeUndefined()
	})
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
