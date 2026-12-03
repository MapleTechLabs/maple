/**
 * An island as a page ships it, for browser tests: the server's markup and state inside an
 * `<astro-island>`, then the client entry run over it as its `client:*` directive would. Test-only.
 */
import start from "./client"
import type { Island } from "./island"
import renderer from "./server"

/** The island's `<astro-island>` with its server markup and state, attached to the document. */
export const serverRendered = async (island: Island, props: unknown): Promise<HTMLElement> => {
	const element = document.body.appendChild(document.createElement("astro-island"))
	element.innerHTML = (await renderer.renderToStaticMarkup(island, props, {}, { hydrate: "visible" })).html
	return element
}

/** Runs the client entry over a server-rendered island. */
export const hydrateIsland = (element: HTMLElement, island: Island, props: unknown): Promise<void> =>
	start(element)(island, props)
