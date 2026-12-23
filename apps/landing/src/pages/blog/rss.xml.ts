import type { APIContext } from "astro"
import { getSortedPosts } from "../../lib/blog"
import { rss } from "../../lib/rss"

export async function GET(context: APIContext) {
	return rss({
		title: "Maple blog",
		description: "Engineering articles and product guides from Maple.",
		site: context.site ?? new URL("https://maple.dev"),
		items: (await getSortedPosts()).map(({ id, data }) => ({
			title: data.title,
			pubDate: data.date,
			description: data.description,
			path: `/blog/${id}/`,
		})),
	})
}
