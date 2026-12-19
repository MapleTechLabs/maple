import { describe, expect, it } from "vitest"
import {
	MAPLE_MCP_SERVER_NAME,
	MAPLE_MCP_SERVER_VERSION,
	MCP_SERVER_JSON_SCHEMA,
	mapleMcpServerManifest,
} from "./mcp-manifest"
import { Array as Arr } from "effect"

// Constraints lifted from the registry schema named in `$schema`.
const NAME_PATTERN = /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/
const REMOTE_URL_PATTERN = /^https?:\/\/[^\s]+$/

describe("mapleMcpServerManifest", () => {
	const manifest = mapleMcpServerManifest({ apiBaseUrl: "https://api.maple.dev/" })

	it("satisfies the server.json required fields and limits", () => {
		expect.soft(manifest.$schema).toBe(MCP_SERVER_JSON_SCHEMA)
		expect.soft(manifest.name).toBe(MAPLE_MCP_SERVER_NAME)
		expect.soft(manifest.name).toMatch(NAME_PATTERN)
		expect.soft(manifest.name.length).toBeGreaterThanOrEqual(3)
		expect.soft(manifest.description.length).toBeGreaterThanOrEqual(1)
		expect.soft(manifest.description.length).toBeLessThanOrEqual(100)
		expect.soft(manifest.title.length).toBeLessThanOrEqual(100)
		expect.soft(manifest.version).toBe(MAPLE_MCP_SERVER_VERSION)
		expect.soft(manifest.repository).toMatchObject({ source: "github" })

		// points one streamable-http remote at the API's /mcp endpoint
		expect.soft(manifest.remotes).toHaveLength(1)
		const [remote] = manifest.remotes
		expect.soft(remote.type).toBe("streamable-http")
		expect.soft(remote.url).toBe("https://api.maple.dev/mcp")
		expect.soft(remote.url).toMatch(REMOTE_URL_PATTERN)
		expect.soft(Arr.map(remote.headers, (h) => h.name)).toEqual(["Authorization"])
		expect.soft(remote.headers[0].isSecret).toBe(true)

		// derives site-relative links from siteUrl
		const staged = mapleMcpServerManifest({
			apiBaseUrl: "https://api.stg.maple.dev",
			siteUrl: "https://stg.maple.dev/",
		})
		expect.soft(staged.websiteUrl).toBe("https://stg.maple.dev/features/ai-mcp-integration")
		expect.soft(staged.icons[0].src).toBe("https://stg.maple.dev/logo192.png")
		expect.soft(staged.remotes[0].url).toBe("https://api.stg.maple.dev/mcp")
	})
})
