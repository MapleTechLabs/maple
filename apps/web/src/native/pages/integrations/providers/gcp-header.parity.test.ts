// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Google Cloud header status line, drawn through `providerHeaderSlots` as the detail page does,
// held to the Foldkit baselines (`__parity__/gcp-header-<state>.html`).
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { componentHtml } from "@maple/views/parity/render"
import { Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { statusResultsOf } from "../hub-fixtures"
import { statusesOf } from "../statuses"
import { providerHeaderSlots } from "../detail/provider-cards"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { GCP_HEADER_STATES } from "./gcp-states"
import type { V2GcpIntegration } from "@maple/domain/http/v2"

const HostMessage = UiSchema.TaggedEnum({ Noop: {} })

const hostOf = (status: V2GcpIntegration) =>
	Html.component({
		name: "GcpHeaderHost",
		props: Schema.Struct({}),
		model: Schema.Struct({}),
		message: HostMessage,
	}).make({
		init: ($) => $.set({}),
		update: { Noop: ($) => $ },
		view: (h) =>
			providerHeaderSlots(h, "gcp", {
				// The statuses as the page holds them once Google Cloud's read answered.
				statuses: statusesOf(statusResultsOf({ gcp: { ok: status } })),
				nowMs: INTEGRATIONS_NOW,
				timeZone: "UTC",
				grants: Policy.allPermissions,
			}).statusLine ?? h.div,
	})

describe("Google Cloud header parity", () => {
	it.each(GCP_HEADER_STATES)("draws the header's %s", async (name, status) => {
		const html = await componentHtml(hostOf(status), {}, Layer.empty)
		await expect(html).toMatchFileSnapshot(`__parity__/gcp-header-${name}.html`)
	})
})
