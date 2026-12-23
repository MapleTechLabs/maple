import { escapeHtml } from "@maple/strings"
import { Array as Arr } from "effect"

export interface FeedItem {
	readonly title: string
	/** Site-relative path. */
	readonly path: string
	readonly pubDate: Date
	readonly description: string
	readonly category?: string | undefined
	/** HTML for readers that render the item body. */
	readonly content?: string | undefined
}

export interface Feed {
	readonly title: string
	readonly description: string
	readonly site: URL
	readonly items: ReadonlyArray<FeedItem>
}

const element = (name: string, text: string | undefined, attributes = "") =>
	text === undefined ? "" : `<${name}${attributes}>${escapeHtml(text)}</${name}>`

/** An RSS 2.0 response. Links end in a slash, the URL each page is served at. */
export const rss = (feed: Feed): Response => {
	const items = Arr.map(feed.items, (item) => {
		const link = new URL(item.path.endsWith("/") ? item.path : `${item.path}/`, feed.site).href
		return `<item>${element("title", item.title)}${element("link", link)}${element("guid", link, ' isPermaLink="true"')}${element("description", item.description)}${element("pubDate", item.pubDate.toUTCString())}${element("category", item.category)}${element("content:encoded", item.content)}</item>`
	})
	return new Response(
		`<?xml version="1.0" encoding="UTF-8"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>${element("title", feed.title)}${element("description", feed.description)}${element("link", feed.site.href)}<language>en-us</language>${Arr.join(items, "")}</channel></rss>`,
		{ headers: { "Content-Type": "application/rss+xml; charset=utf-8" } },
	)
}
