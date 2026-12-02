// Baselines: the Foldkit uptime form's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import { UptimeMonitorPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import * as Menu from "@maple/views/ui/menu"
import { Array as Arr, Result, Schema } from "effect"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { DESTINATION_ID, destinationRow, ORG } from "../../../../page/kit/alert-test-rows"
import { LIMIT_REACHED_CODE } from "../../../../page/kit/uptime/commands"
import { heartbeatMonitor, httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { Message } from "../../../../page/alerts/uptime-form/message"
import type { Model } from "../../../../page/alerts/uptime-form/model"
import { init, update } from "../../../../page/alerts/uptime-form/update"
import { view } from "../../../../page/alerts/uptime-form/view"
import { ALLOWANCE, MULTISTEP_MONITOR, PASSED_TEST, FAILED_TEST, POST_MONITOR, ZONES } from "./states"

const context: PageContext = { orgId: Schema.decodeSync(OrgId)(ORG), pinnedNamespace: null, timeZone: "UTC" }
const failure = toLoadFailure(new Error("The API is down"))
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const LIMIT_MESSAGE = "This organization already has 25 uptime monitors, the most its plan allows."

type Step = (model: Model) => Message

const send =
	(message: Message): Step =>
	() =>
		message
const session = (grants: ReadonlyArray<Policy.Permission>) =>
	send(Message.CompletedFetchSession({ orgId: ORG, grants }))
const services = send(Message.CompletedFetchServices({ services: ["checkout", "search"] }))
const zones = send(Message.CompletedReadTimeZones({ zones: ZONES }))
const destinations = send(Message.UpdatedDestinations({ orgId: ORG, rows: [destinationRow()] }))
const text = (field: Parameters<typeof Message.ChangedText>[0]["field"], value: string) =>
	send(Message.ChangedText({ field, value }))
const kind = (picked: Model["form"]["kind"]) => send(Message.PickedKind({ kind: picked }))
const allowance = (used: number, isBilledPastIncluded: boolean) =>
	send(
		Message.CompletedFetchAllowance({
			orgId: ORG,
			allowance: { ...ALLOWANCE, used, isBilledPastIncluded },
		}),
	)
const existing =
	(result: Result.Result<ReturnType<typeof httpMonitor>, typeof failure>): Step =>
	(model) =>
		Message.CompletedFetchExisting({ key: model.existing.key ?? "", result })
const pick = send(
	Message.GotDestinationMenuMessage({
		message: Menu.Message.ClickedItem({ index: 0, item: { kind: "Item", value: DESTINATION_ID } }),
	}),
)

const loaded: ReadonlyArray<Step> = [session(ENGINEER), services, zones, destinations]
const ready: ReadonlyArray<Step> = [...loaded, text("url", "https://api.acme.dev/health")]

type Search = Model["search"]
const editOf = (monitor: ReturnType<typeof httpMonitor>): Search => ({
	monitorId: Schema.encodeSync(UptimeMonitorPublicId)(monitor.id),
})
const EDIT = editOf(httpMonitor())

/** Each state: its name, the route's search and the steps from entry. */
const STATES: ReadonlyArray<readonly [string, Search, ReadonlyArray<Step>]> = [
	["entry", {}, []],
	["prefilled", { serviceName: "checkout-api", kind: "tcp" }, loaded],
	["new", {}, loaded],
	["ready", {}, ready],
	["private-host", {}, [...loaded, text("url", "http://127.0.0.1:8080/health")]],
	[
		"post-body",
		{},
		[...ready, send(Message.ChangedMethod({ method: "POST" })), text("body", '{"ping":true}')],
	],
	[
		"assertions",
		{},
		[
			...ready,
			send(Message.AddedAssertion()),
			send(Message.AddedAssertion()),
			send(Message.AddedAssertion()),
			send(Message.ChangedAssertionType({ id: 4, type: "json_path" })),
			send(Message.ChangedAssertion({ id: 4, part: "target", value: "$.status" })),
			send(Message.ChangedAssertionType({ id: 5, type: "header" })),
			send(Message.ChangedAssertion({ id: 5, part: "op", value: "exists" })),
			send(Message.RemovedAssertion({ id: 2 })),
		],
	],
	["interval", {}, [...ready, send(Message.PickedInterval({ seconds: 300 })), text("timeoutMs", "abc")]],
	["tcp", {}, [...loaded, kind("tcp"), text("host", "db.acme.dev"), text("port", "99999")]],
	[
		"dns",
		{},
		[
			...loaded,
			kind("dns"),
			text("hostname", "example.com"),
			send(Message.ChangedRecordType({ recordType: "MX" })),
			text("expected", "mail.example.com"),
		],
	],
	["heartbeat", {}, [...loaded, kind("heartbeat")]],
	[
		"heartbeat-cron",
		{},
		[
			...loaded,
			kind("heartbeat"),
			text("name", "nightly"),
			send(Message.ChangedScheduleMode({ mode: "cron" })),
			text("cronExpression", "every night"),
			text("cronTimezone", "Europe/Paris"),
			send(Message.ChangedGraceUnit({ unit: "seconds" })),
		],
	],
	["picked", {}, [...ready, pick, text("serviceName", "search")]],
	[
		"unknown-destination",
		{},
		[session(ENGINEER), destinations, pick, send(Message.UpdatedDestinations({ orgId: ORG, rows: [] }))],
	],
	["testing", {}, [...ready, send(Message.ClickedTest())]],
	[
		"test-passed",
		{},
		[
			...ready,
			send(Message.ClickedTest()),
			send(Message.CompletedTest({ result: Result.succeed(PASSED_TEST) })),
		],
	],
	[
		"test-failed",
		{},
		[
			...ready,
			send(Message.ClickedTest()),
			send(Message.CompletedTest({ result: Result.succeed(FAILED_TEST) })),
		],
	],
	[
		"test-error",
		{},
		[
			...ready,
			send(Message.ClickedTest()),
			send(Message.CompletedTest({ result: Result.fail(failure) })),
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
	[
		"limit-reached",
		{},
		[
			...ready,
			send(Message.ClickedSave()),
			send(
				Message.CompletedSave({
					result: Result.fail({ ...failure, message: LIMIT_MESSAGE, code: LIMIT_REACHED_CODE }),
				}),
			),
		],
	],
	["allowance-last", {}, [...ready, allowance(9, true)]],
	["allowance-billed", {}, [...ready, allowance(12, true)]],
	["allowance-card", {}, [...ready, allowance(10, false)]],
	["member", {}, [session(MEMBER)]],
	["edit-loading", EDIT, [session(ENGINEER)]],
	["edit-failed", EDIT, [session(ENGINEER), existing(Result.fail(failure))]],
	["edit-loaded", EDIT, [...loaded, existing(Result.succeed(httpMonitor()))]],
	["edit-post", editOf(POST_MONITOR), [...loaded, existing(Result.succeed(POST_MONITOR))]],
	["edit-heartbeat", editOf(heartbeatMonitor()), [...loaded, existing(Result.succeed(heartbeatMonitor()))]],
	["edit-multistep", editOf(MULTISTEP_MONITOR), [...loaded, existing(Result.succeed(MULTISTEP_MONITOR))]],
	["edit-member", EDIT, [session(MEMBER), existing(Result.succeed(httpMonitor()))]],
]

const modelOf = (search: Search, list: ReadonlyArray<Step>): Model =>
	Arr.reduce(
		list,
		init({ _tag: "AlertsUptimeNew", search }, context).model,
		(model, step) => update(model, step(model), context).model,
	)

describe("uptime form baselines", () => {
	it.each(STATES)("draws %s", async (name, search, list) => {
		const html = await foldkitHtml<Message>((h) => view(modelOf(search, list), { context }, h))
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
