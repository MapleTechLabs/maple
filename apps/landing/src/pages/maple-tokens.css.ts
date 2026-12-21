import tokens from "@maple/ui/styles/tokens.css?raw"
import type { APIRoute } from "astro"

// Keep the Tailwind theme and its utilities intact, including the light and dark palettes.
export const GET: APIRoute = () =>
	new Response(tokens, { headers: { "Content-Type": "text/css; charset=utf-8" } })
