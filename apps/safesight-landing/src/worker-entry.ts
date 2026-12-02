import { Array as Arr, Record as Rec } from "effect"
/**
 * The deployed landing's Worker entry: static assets off the ASSETS binding with security
 * headers, and the built 404 page for unknown paths. `worker.ts` declares the Worker.
 */
interface AssetsBinding {
	readonly fetch: (request: Request) => Promise<Response>
}

// Every script and style is a same-origin file; Astro inlines no script on this page.
const CONTENT_SECURITY_POLICY = Arr.join(
	[
		"default-src 'self'",
		"script-src 'self'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data:",
		"font-src 'self'",
		"object-src 'none'",
		"base-uri 'none'",
		"form-action 'none'",
		"frame-ancestors 'none'",
	],
	"; ",
)

const SECURITY_HEADERS = {
	"content-security-policy": CONTENT_SECURITY_POLICY,
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "strict-origin-when-cross-origin",
	"cross-origin-opener-policy": "same-origin",
	"permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
	"strict-transport-security": "max-age=31536000",
} as const satisfies Readonly<Record<string, string>>

const withSecurityHeaders = (response: Response, status: number = response.status): Response => {
	// Asset responses can be immutable; copy before setting headers.
	const secured = new Response(response.body, {
		status,
		statusText: response.statusText,
		headers: response.headers,
	})
	for (const [name, value] of Rec.toEntries(SECURITY_HEADERS)) secured.headers.set(name, value)
	return secured
}

const serve = async (request: Request, assets: AssetsBinding): Promise<Response> => {
	const asset = await assets.fetch(request)
	if (asset.status !== 404) return withSecurityHeaders(asset)
	// A fresh GET: the first fetch may have consumed the original request's body.
	const notFound = await assets.fetch(new Request(new URL("/404.html", request.url)))
	return withSecurityHeaders(notFound, 404)
}

export default {
	fetch: (request: Request, env: { readonly ASSETS: AssetsBinding }): Promise<Response> =>
		serve(request, env.ASSETS),
}
