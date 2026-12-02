// Baselines: the Foldkit SLO form's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { SloPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Menu from "@maple/views/ui/menu"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { DESTINATION_ID, destinationRow, ORG } from "../../../../page/kit/alert-test-rows"
import { searchSlo } from "../../../../page/alerts/shared/slo-test-fixtures"
import { Message } from "../../../../page/alerts/slo-form/message"
import type { Model } from "../../../../page/alerts/slo-form/model"
import { init, update } from "../../../../page/alerts/slo-form/update"
import { view } from "../../../../page/alerts/slo-form/view"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const failure = toLoadFailure(new Error("The API is down"))
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const EDITED = searchSlo({ target_percent: 99.7 })

type Step = (model: Model) => Message

const send =
	(message: Message): Step =>
	() =>
		message
const session = (grants: ReadonlyArray<Policy.Permission>) =>
	send(Message.CompletedFetchSession({ orgId: ORG, grants }))
const services = send(Message.CompletedFetchServices({ services: ["checkout", "search"] }))
const destinations = send(Message.UpdatedDestinations({ orgId: ORG, rows: [destinationRow()] }))
const text = (field: "name" | "serviceName" | "customTarget" | "environments", value: string) =>
	send(Message.ChangedText({ field, value }))
const existing =
	(result: Result.Result<typeof EDITED, typeof failure>): Step =>
	(model) =>
		Message.CompletedFetchExisting({ key: model.existing.key ?? "", result })
const pick = (tier: "critical" | "warning") =>
	send(
		Message.GotDestinationMenuMessage({
			tier,
			message: Menu.Message.ClickedItem({ index: 0, item: { kind: "Item", value: DESTINATION_ID } }),
		}),
	)

const ready: ReadonlyArray<Step> = [
	session(ENGINEER),
	services,
	destinations,
	text("name", "Checkout API"),
	text("serviceName", "checkout"),
]

type Search = Model["search"]
const EDIT: Search = { sloId: Schema.encodeSync(SloPublicId)(EDITED.id) }

/** Each state: its name, the route's search and the steps from entry. */
export const SLO_FORM_STATES: ReadonlyArray<readonly [string, Search, ReadonlyArray<Step>]> = [
	["entry", {}, []],
	["prefilled-service", { serviceName: "checkout" }, [session(ENGINEER), services]],
	["new", {}, [session(ENGINEER), services, destinations]],
	["ready", {}, ready],
	[
		"latency",
		{},
		[
			...ready,
			send(Message.PickedSliType({ sliType: "latency" })),
			send(Message.PickedThreshold({ thresholdMs: 1000 })),
		],
	],
	[
		"custom-target",
		{},
		[...ready, send(Message.PickedTarget({ target: "custom" })), text("customTarget", "99.8")],
	],
	[
		"custom-invalid",
		{},
		[...ready, send(Message.PickedTarget({ target: "custom" })), text("customTarget", "99.9999")],
	],
	[
		"low-target",
		{},
		[...ready, send(Message.PickedTarget({ target: "custom" })), text("customTarget", "90")],
	],
	[
		"lowest-target",
		{},
		[...ready, send(Message.PickedTarget({ target: "custom" })), text("customTarget", "50")],
	],
	[
		"window-7",
		{},
		[
			...ready,
			send(Message.PickedTarget({ target: "99.99" })),
			send(Message.PickedWindow({ windowDays: 7 })),
		],
	],
	["alerting-off", {}, [...ready, send(Message.ToggledAlerting())]],
	["picked", {}, [...ready, pick("critical"), pick("warning")]],
	[
		"unknown-destination",
		{},
		[
			session(ENGINEER),
			pick("critical"),
			destinations,
			send(Message.UpdatedDestinations({ orgId: ORG, rows: [] })),
		],
	],
	["saving", {}, [...ready, send(Message.ClickedSave())]],
	[
		"save-failed",
		{},
		[
			...ready,
			send(Message.ClickedSave()),
			send(Message.CompletedSave({ result: Result.fail(failure) })),
		],
	],
	["member", {}, [session(MEMBER)]],
	["edit-loading", EDIT, [session(ENGINEER)]],
	["edit-failed", EDIT, [session(ENGINEER), existing(Result.fail(failure))]],
	["edit-loaded", EDIT, [session(ENGINEER), services, destinations, existing(Result.succeed(EDITED))]],
	["edit-member", EDIT, [session(MEMBER), existing(Result.succeed(EDITED))]],
]

const modelOf = (search: Search, list: ReadonlyArray<Step>): Model =>
	Arr.reduce(
		list,
		init({ _tag: "AlertsSloNew", search }, context).model,
		(model, step) => update(model, step(model), context).model,
	)

describe("SLO form baselines", () => {
	it.each(SLO_FORM_STATES)("draws %s", async (name, search, list) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(search, list), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
