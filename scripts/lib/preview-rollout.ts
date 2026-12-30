/**
 * Tells a preview that is still rolling out from one that is broken (scripts/preview-seed-smoke.ts).
 * Dependency-free: CI runs its test before any install.
 */

/** Cloudflare's own page for a location the new Worker has not reached: the request ran no code. */
export const isWorkerMissing = (body: string): boolean => /<title>\s*Script not found\b/i.test(body)

/** An error body for the log: an HTML page's title, which says more than its first 500 characters. */
export const describeBody = (body: string): string => {
	const title = /<title>([^<]*)<\/title>/i.exec(body)?.[1]?.trim()
	return title ? `HTML page "${title}"` : body.slice(0, 500)
}

/** The page's own `/assets/*.js` files: its scripts and the modules it preloads. */
export const assetScriptsOf = (html: string): ReadonlyArray<string> => [
	...new Set(Array.from(html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.js)"/g), (match) => match[1] ?? "")),
]

/** A missing asset is answered with the app's HTML at 200, so only the type tells them apart. */
export const isJavaScript = (contentType: string | null): boolean =>
	/^(?:text|application)\/javascript\b/i.test(contentType ?? "")
