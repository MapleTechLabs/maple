import { DateTime } from "effect"
import { expect, it } from "vitest"
import { rss } from "./rss"

it("escapes text, makes links absolute with a trailing slash and leaves out empty elements", async () => {
	const response = rss({
		title: "Q&A",
		description: "d",
		site: new URL("https://example.com"),
		items: [
			{
				title: "a < b",
				path: "/blog/a",
				pubDate: DateTime.toDateUtc(DateTime.makeUnsafe(0)),
				description: "x",
				content: "<p>hi</p>",
			},
		],
	})
	expect(response.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8")
	const xml = await response.text()
	expect(xml).toContain("<title>Q&amp;A</title>")
	expect(xml).toContain(
		'<item><title>a &lt; b</title><link>https://example.com/blog/a/</link><guid isPermaLink="true">https://example.com/blog/a/</guid><description>x</description><pubDate>Thu, 01 Jan 1970 00:00:00 GMT</pubDate><content:encoded>&lt;p&gt;hi&lt;/p&gt;</content:encoded></item>',
	)
})
