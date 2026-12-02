// Baselines: the Foldkit Google Cloud header status line (`gcpHeaderStatus`) per connection mix,
// written while the Foldkit page still renders.
import { foldkitHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { gcpHeaderStatus } from "../../../../page/infra-integrations/gcp/integration/view-gcp"
import type { Message } from "../../../../page/integrations/message"
import { foldkitModelOf } from "../detail/foldkit-model"
import { GCP_HEADER_STATES } from "./gcp-states"

describe("Google Cloud header baselines", () => {
	it.each(GCP_HEADER_STATES)("draws the header's %s", async (name, status) => {
		const model = foldkitModelOf({ integration: "gcp", statuses: { gcp: { ok: status } } })
		const html = await foldkitHtml<Message>((h) => gcpHeaderStatus(h, model))
		await expect(html).toMatchFileSnapshot(`__parity__/gcp-header-${name}.html`)
	})
})
