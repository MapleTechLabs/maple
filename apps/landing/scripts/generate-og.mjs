import { readFile, writeFile } from "node:fs/promises"
// A devDependency of this workspace, so the landing build never loads it.
import { chromium } from "playwright"

const landing = new URL("../", import.meta.url)
const dataUrl = async (path, mime) =>
	`data:${mime};base64,${(await readFile(new URL(path, landing))).toString("base64")}`
const tokens = await readFile(new URL("../../packages/ui/src/styles/tokens.css", landing), "utf8")
const darkTokens = tokens.match(/\.dark\s*\{([^}]+)\}/)[1]
const font = await dataUrl(
	"node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
	"font/woff2",
)
const mono = await dataUrl(
	"node_modules/@fontsource-variable/geist-mono/files/geist-mono-latin-wght-normal.woff2",
	"font/woff2",
)
const logo = await dataUrl("public/favicon.svg", "image/svg+xml")
const cards = [
	{
		file: "og-design-system.png",
		art: "features/distributed-tracing.webp",
		label: "DESIGN SYSTEM",
		title: "The building<br>blocks of<br><em>Maple.</em>",
		footer: "Tokens · Components · Data visualization",
		url: "maple.dev/design-system",
	},
	{
		file: "og-pricing.png",
		art: "maple-pricing-trade-route.webp",
		label: "MAPLE CLOUD",
		title: "Estimate your<br>monthly bill.<br><em>Include storage<br>and retention.</em>",
		footer: "Ingest \u00b7 Storage \u00b7 Replays \u00b7 Events",
		url: "maple.dev/pricing",
	},
	{
		file: "og-local.png",
		art: "features/log-management.webp",
		label: "MAPLE LOCAL",
		title: "Run Maple<br>on localhost.<br><em>No account<br>required.</em>",
		footer: "One binary \u00b7 Offline mode",
		url: "maple.dev/local",
	},
	{
		file: "og-superwall.png",
		art: "features/distributed-tracing.webp",
		label: "CUSTOMER STORY",
		title: "How Superwall<br>investigates<br><em>production<br>with agents.</em>",
		footer: "Engineering at Superwall",
		url: "maple.dev/customers/superwall",
	},
	{
		file: "og-migrate.png",
		art: "maple-compare-panorama.webp",
		label: "MIGRATION GUIDE",
		title: "Try Maple<br>in parallel.<br><em>Start with<br>one service.</em>",
		footer: "Check coverage, cost and rollback",
		url: "maple.dev/migrate",
	},
	{
		file: "og-posthog.png",
		art: "maple-pricing-trade-route.webp",
		label: "SWITCHING FROM POSTHOG",
		title: "5 million events.<br>20,000 replays.<br><em>One month<br>of usage.</em>",
		footer: "Browser SDK migration",
		url: "maple.dev/blog/fix-your-posthog-bill",
	},
	{
		file: "og-guides.png",
		art: "features/distributed-tracing.webp",
		label: "ENGINEERING GUIDES",
		title: "Instrument<br>your services.<br><em>Follow the<br>request.</em>",
		footer: "OpenTelemetry \u00b7 Operations \u00b7 Costs",
		url: "maple.dev/guides",
	},
	{
		file: "og-datadog-pricing.png",
		art: "maple-pricing-trade-route.webp",
		label: "PRICING GUIDE",
		title: "Datadog<br>pricing.<br><em>Work through<br>the bill.</em>",
		footer: "Usage and cost examples",
		url: "maple.dev/guides/datadog-pricing",
	},
	{
		file: "og-grafana-cloud-pricing.png",
		art: "maple-pricing-trade-route.webp",
		label: "PRICING GUIDE",
		title: "Grafana Cloud<br>pricing.<br><em>Work through<br>the bill.</em>",
		footer: "Usage and cost examples",
		url: "maple.dev/guides/grafana-cloud-pricing",
	},
	{
		file: "og-honeycomb-pricing.png",
		art: "maple-pricing-trade-route.webp",
		label: "PRICING GUIDE",
		title: "Honeycomb<br>pricing.<br><em>Work through<br>the bill.</em>",
		footer: "Usage and cost examples",
		url: "maple.dev/guides/honeycomb-pricing",
	},
	{
		file: "og-posthog-pricing.png",
		art: "maple-pricing-trade-route.webp",
		label: "PRICING GUIDE",
		title: "PostHog<br>pricing.<br><em>Work through<br>the bill.</em>",
		footer: "Usage and cost examples",
		url: "maple.dev/guides/posthog-pricing",
	},
	{
		file: "og-sentry-pricing.png",
		art: "maple-pricing-trade-route.webp",
		label: "PRICING GUIDE",
		title: "Sentry<br>pricing.<br><em>Work through<br>the bill.</em>",
		footer: "Usage and cost examples",
		url: "maple.dev/guides/sentry-pricing",
	},

	{
		file: "og-image.png",
		art: "maple-rome-balanced.webp",
		label: "TRACES, LOGS AND METRICS",
		title: "Find the span<br>that broke<br><em>checkout.</em>",
		footer: "OpenTelemetry for engineers and their agents",
		url: "maple.dev",
	},
	{
		file: "og-docs.png",
		art: "features/log-management.webp",
		label: "DOCUMENTATION",
		title: "Instrument<br>your stack.<br><em>Understand<br>every signal.</em>",
		footer: "Guides · SDKs · Self-hosting",
		url: "maple.dev/docs",
	},
]

const browser = await chromium.launch()
try {
	const page = await browser.newPage({ viewport: { width: 1200, height: 630 }, deviceScaleFactor: 1 })
	for (const card of cards) {
		const art = await dataUrl(`public/art/${card.art}`, "image/webp")
		await page.setContent(`<!doctype html><html><head><style>
			@font-face { font-family: Geist; src: url('${font}'); font-weight: 100 900; }
			@font-face { font-family: Mono; src: url('${mono}'); font-weight: 100 900; }
			:root { ${darkTokens} }
			* { box-sizing: border-box; }
			body { margin: 0; width: 1200px; height: 630px; overflow: hidden; background: var(--background); color: var(--foreground); font-family: Geist; }
			.art { position: absolute; right: -40px; bottom: 0; width: 945px; height: 630px; object-fit: cover; }
			.shade { position: absolute; inset: 0; background: linear-gradient(90deg, var(--background) 0%, var(--background) 26%, transparent 70%), linear-gradient(0deg, var(--background), transparent 24%); }
			main { position: relative; padding: 42px 52px; height: 100%; }
			.brand { display: flex; align-items: center; gap: 10px; font-size: 30px; font-weight: 650; letter-spacing: -1px; }
			.brand img { width: 43px; height: 43px; }
			.label { margin-top: 39px; font: 14px Mono; letter-spacing: 2px; color: var(--primary); }
			h1 { margin: 18px 0 0; font-size: 66px; line-height: 1.04; letter-spacing: -.04em; font-weight: 700; }
			em { font-style: normal; color: var(--primary); }
			footer { position: absolute; bottom: 38px; left: 52px; right: 52px; display: flex; justify-content: space-between; font: 16px Mono; }
			.url { color: var(--foreground); }
		</style></head><body><img class="art" src="${art}" alt=""><div class="shade"></div><main>
			<div class="brand"><img src="${logo}" alt="">Maple</div>
			<div class="label">${card.label}</div><h1>${card.title}</h1>
			<footer><span>${card.footer}</span><span class="url">${card.url}</span></footer>
		</main></body></html>`)
		await page.evaluate(async () => {
			await document.fonts.ready
			await Promise.all(Array.from(document.images, (image) => image.decode()))
		})
		const png = await page.screenshot({ type: "png" })
		await writeFile(new URL(`public/${card.file}`, landing), png)
		// The application has the same generic social preview as the marketing site.
		if (card.file === "og-image.png") {
			await writeFile(new URL("../web/public/og-image.png", landing), png)
			await writeFile(new URL("../../.github/assets/maple-hero.png", landing), png)
		}
		console.log(`Generated ${card.file} (1200 × 630)`)
	}
} finally {
	await browser.close()
}
