import { expect, test } from "bun:test"
import { assetScriptsOf, describeBody, isJavaScript, isWorkerMissing } from "./preview-rollout.ts"

const MISSING = `<!DOCTYPE html>\n<html><head>\n<title>Script not found | api-pr-1.maple.dev | Cloudflare</title>`

test("only Cloudflare's missing Worker page counts as a rollout", () => {
	expect(isWorkerMissing(MISSING)).toBe(true)
	expect(isWorkerMissing(`{"error":"Script not found"}`)).toBe(false)
	expect(isWorkerMissing("<title>Worker threw exception | maple.dev | Cloudflare</title>")).toBe(false)
})

test("an HTML error is logged by its title, anything else by its start", () => {
	expect(describeBody(MISSING)).toBe(`HTML page "Script not found | api-pr-1.maple.dev | Cloudflare"`)
	expect(describeBody("x".repeat(600))).toHaveLength(500)
})

test("lists the page's own scripts once, and no third-party script or stylesheet", () => {
	const html = `<script type="module" crossorigin src="/assets/boot-a1.js"></script>
<link rel="modulepreload" crossorigin href="/assets/Schema-b2.js">
<link rel="modulepreload" crossorigin href="/assets/boot-a1.js">
<link rel="stylesheet" href="/assets/index-c3.css">
<link rel="preload" as="script" href="https://clerk.example/clerk.browser.js">`
	expect(assetScriptsOf(html)).toEqual(["/assets/boot-a1.js", "/assets/Schema-b2.js"])
})

test("the app's HTML is not JavaScript", () => {
	expect(isJavaScript("text/javascript; charset=utf-8")).toBe(true)
	expect(isJavaScript("application/javascript")).toBe(true)
	expect(isJavaScript("text/html; charset=utf-8")).toBe(false)
	expect(isJavaScript(null)).toBe(false)
})
