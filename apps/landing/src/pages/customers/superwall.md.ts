import type { APIRoute } from "astro"
import { getSortedStories } from "../../lib/customers"
import { blocks, docHeader, markdown } from "../../lib/page-markdown"

// Keep the founder disclosure and attribution intact. Omit the three interactive demo frames.
export const GET: APIRoute = async () => {
	const story = (await getSortedStories()).find((entry) => entry.id === "superwall")
	if (!story?.body) throw new Error("Missing published Superwall story")
	const { title, author, authorRole, date } = story.data
	const text = story.body
		.replace(/^import ProductFrame .*$/gm, "")
		.replace(/^<ProductFrame .*\/>$/gm, "")
		.trim()
	return markdown(
		blocks(docHeader(title), `${author}, ${authorRole} · ${date.toISOString().slice(0, 10)}`, text),
	)
}
