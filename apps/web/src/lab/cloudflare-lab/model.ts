import { Schema } from "effect"
import { defineMessageUnion } from "foldkit/message"
import * as Zone from "../../page/infra-integrations/cloudflare/zone/model"

// `/lab/cloudflare`: the Cloudflare zone page, whole, over a copy of production data. The list and
// the Worker page are on `/lab/cloudflare-list` and `/lab/cloudflare-worker` (Effect UI).

export const LAB_PAGES = ["zone"] as const
export const LabPage = Schema.Literals(LAB_PAGES)
export type LabPage = typeof LabPage.Type

export const PAGE_LABEL = {
	zone: "Zone · maple.dev",
} as const satisfies Record<LabPage, string>

/** The browser's zone, read before init: the chart axes and tooltips print in it. */
export const Flags = Schema.Struct({ timeZone: Schema.String })
export type Flags = typeof Flags.Type

export const Model = Schema.Struct({
	timeZone: Schema.String,
	page: LabPage,
	zone: Zone.Model,
})
export type Model = typeof Model.Type

export const Message = defineMessageUnion({
	ClickedLabPage: { page: LabPage },
	GotZoneMessage: { message: Zone.Message },
})
export type Message = typeof Message.Type
