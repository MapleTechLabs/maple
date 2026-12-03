import { BRANDS } from "@maple/domain/brand"
import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { brandIndexHtml } from "../../vite-plugin-brand"

const maple = BRANDS.maple
const ENTRY = `<script type="module" src="/src/entry.ts"></script>`

/** The markers the brand rewrite looks for, as index.html carries them. */
const indexHtml = (description: string = maple.description) => `<!doctype html>
<html lang="en">
	<head>
		<title>Maple</title>
		<meta name="description" content="${description}" />
		<meta name="theme-color" content="${maple.themeColor}" />
		<meta property="og:title" content="Maple" />
		<meta property="og:image" content="/og-image.png" />
		<meta name="twitter:title" content="Maple" />
		<meta name="twitter:image" content="/og-image.png" />
		<link rel="icon" href="/favicon.svg" />
		<link rel="icon" href="/favicon.ico" />
		<link rel="apple-touch-icon" href="/logo192.png" />
		<link rel="manifest" href="/manifest.json" />
	</head>
	<body>
		<div id="app"><div class="maple-bootshell">tree</div></div>
		${ENTRY}
	</body>
</html>`

describe("brandIndexHtml", () => {
	it("leaves a Maple build as it is, apart from its data-brand", () => {
		const html = brandIndexHtml(indexHtml(), "maple")
		expect(html).toBe(Str.replace(`<html lang="en">`, `<html lang="en" data-brand="maple">`)(indexHtml()))
	})

	it("rebrands a Safesight build's title, description, icons and splash", () => {
		const html = brandIndexHtml(indexHtml(), "safesight")
		const safesight = BRANDS.safesight
		expect(html).toContain(`data-brand="safesight"`)
		expect(html).toContain(`<title>${safesight.name}</title>`)
		expect(html).toContain(safesight.description)
		expect(html).not.toContain(maple.description)
		expect(html).toContain(`href="/brand/safesight/favicon.svg"`)
		expect(html).toContain(`aria-label="Loading Safesight"`)
		expect(html).not.toContain(">tree<")
		expect(html).toContain(ENTRY)
	})

	it("fails the build when index.html no longer carries the Maple description", () => {
		expect(() => brandIndexHtml(indexHtml("Something else entirely"), "safesight")).toThrow(/description/)
	})
})
