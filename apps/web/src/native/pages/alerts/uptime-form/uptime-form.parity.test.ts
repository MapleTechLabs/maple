// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit uptime form drew before it was removed
// (`__parity__/<state>.html`, written while both pages rendered the same markup).
import { UptimeMonitorPublicId } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { destinationRow, ORG } from "../../../../page/kit/alert-test-rows"
import { LIMIT_REACHED_CODE } from "../../../../page/kit/uptime/commands"
import { emptyForm, type Form } from "../../../../page/kit/uptime/form"
import { DESTINATION, heartbeatMonitor, httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import type { UptimeFormModel } from "./def"
import { addAssertion, changedText, configKey, mapAssertion, named, retyped, withPatch } from "./edit"
import {
	type UptimeFormAnswers,
	seededUptimeForm,
	uptimeFormFixtureLayer,
	uptimeFormFixtureProps,
} from "./fixtures"
import { ALLOWANCE, FAILED_TEST, MULTISTEP_MONITOR, PASSED_TEST, POST_MONITOR, ZONES } from "./states"

const failure = toLoadFailure(new Error("The API is down"))
const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])
const LIMIT_MESSAGE = "This organization already has 25 uptime monitors, the most its plan allows."

const loaded: UptimeFormAnswers = {
	grants: ENGINEER,
	services: ["checkout", "search"],
	timeZones: ZONES,
	destinations: [destinationRow()],
}
const allowance = (used: number, isBilledPastIncluded: boolean): UptimeFormAnswers => ({
	...loaded,
	allowance: { ...ALLOWANCE, used, isBilledPastIncluded },
})

type Edit = (form: Form) => Form
const text =
	(field: Parameters<typeof changedText>[1], value: string): Edit =>
	(form) =>
		changedText(form, field, value)
const patch =
	(fields: Partial<Form>): Edit =>
	(form) =>
		withPatch(form, fields)
const kind =
	(picked: Form["kind"]): Edit =>
	(form) =>
		named({ ...form, kind: picked })
const formOf = (...edits: ReadonlyArray<Edit>): Form =>
	Arr.reduce(edits, emptyForm(), (form, edit) => edit(form))

const READY = formOf(text("url", "https://api.acme.dev/health"))
const seed = (form: Form, fields: Partial<UptimeFormModel> = {}): Partial<UptimeFormModel> => ({
	form,
	...fields,
})
const tested = (fields: Partial<UptimeFormModel>) =>
	seed(READY, { testedConfig: configKey(READY), ...fields })

type Search = Readonly<{ monitorId?: string; serviceName?: string; kind?: string }>
const editOf = (monitor: ReturnType<typeof httpMonitor>): Search => ({
	monitorId: Schema.encodeSync(UptimeMonitorPublicId)(monitor.id),
})
const EDIT = editOf(httpMonitor())
const edit = (monitor: ReturnType<typeof httpMonitor>): UptimeFormAnswers => ({
	...loaded,
	existing: Effect.succeed(monitor),
})

type State = Readonly<{ answers: UptimeFormAnswers; search?: Search; seed?: Partial<UptimeFormModel> }>

const STATES: ReadonlyArray<readonly [string, State]> = [
	["entry", { answers: { isSessionPending: true } }],
	["prefilled", { answers: loaded, search: { serviceName: "checkout-api", kind: "tcp" } }],
	["new", { answers: loaded }],
	["ready", { answers: loaded, seed: seed(READY) }],
	["private-host", { answers: loaded, seed: seed(formOf(text("url", "http://127.0.0.1:8080/health"))) }],
	[
		"post-body",
		{
			answers: loaded,
			seed: seed(
				formOf(
					text("url", "https://api.acme.dev/health"),
					patch({ method: "POST" }),
					text("body", '{"ping":true}'),
				),
			),
		},
	],
	[
		"assertions",
		{
			answers: loaded,
			seed: seed(
				formOf(
					text("url", "https://api.acme.dev/health"),
					addAssertion,
					addAssertion,
					addAssertion,
					(form) => mapAssertion(form, 4, (row) => retyped(row, "json_path")),
					(form) => mapAssertion(form, 4, (row) => ({ ...row, target: "$.status" })),
					(form) => mapAssertion(form, 5, (row) => retyped(row, "header")),
					(form) => mapAssertion(form, 5, (row) => ({ ...row, op: "exists" })),
					(form) =>
						withPatch(form, { assertions: Arr.filter(form.assertions, (row) => row.id !== 2) }),
				),
			),
		},
	],
	[
		"interval",
		{
			answers: loaded,
			seed: seed(
				formOf(
					text("url", "https://api.acme.dev/health"),
					patch({ intervalSeconds: 300 }),
					text("timeoutMs", "abc"),
				),
			),
		},
	],
	[
		"tcp",
		{
			answers: loaded,
			seed: seed(formOf(kind("tcp"), text("host", "db.acme.dev"), text("port", "99999"))),
		},
	],
	[
		"dns",
		{
			answers: loaded,
			seed: seed(
				formOf(
					kind("dns"),
					text("hostname", "example.com"),
					patch({ recordType: "MX" }),
					text("expected", "mail.example.com"),
				),
			),
		},
	],
	["heartbeat", { answers: loaded, seed: seed(formOf(kind("heartbeat"))) }],
	[
		"heartbeat-cron",
		{
			answers: loaded,
			seed: seed(
				formOf(
					kind("heartbeat"),
					text("name", "nightly"),
					patch({ scheduleMode: "cron" }),
					text("cronExpression", "every night"),
					text("cronTimezone", "Europe/Paris"),
					patch({ graceUnit: "seconds" }),
				),
			),
		},
	],
	[
		"picked",
		{ answers: loaded, seed: seed({ ...READY, destinationIds: [DESTINATION], serviceName: "search" }) },
	],
	[
		"unknown-destination",
		{
			answers: { grants: ENGINEER, destinations: [] },
			seed: seed({ ...emptyForm(), destinationIds: [DESTINATION] }),
		},
	],
	["testing", { answers: loaded, seed: tested({ isTesting: true }) }],
	["test-passed", { answers: loaded, seed: tested({ testResult: PASSED_TEST }) }],
	["test-failed", { answers: loaded, seed: tested({ testResult: FAILED_TEST }) }],
	["test-error", { answers: loaded, seed: tested({ testFailure: failure }) }],
	["saving", { answers: loaded, seed: seed(READY, { isSaving: true }) }],
	["save-failed", { answers: loaded, seed: seed(READY, { saveFailure: failure }) }],
	[
		"limit-reached",
		{
			answers: loaded,
			seed: seed(READY, {
				saveFailure: { ...failure, message: LIMIT_MESSAGE, code: LIMIT_REACHED_CODE },
			}),
		},
	],
	["allowance-last", { answers: allowance(9, true), seed: seed(READY) }],
	["allowance-billed", { answers: allowance(12, true), seed: seed(READY) }],
	["allowance-card", { answers: allowance(10, false), seed: seed(READY) }],
	["member", { answers: { grants: MEMBER } }],
	["edit-loading", { answers: { grants: ENGINEER }, search: EDIT }],
	["edit-failed", { answers: { grants: ENGINEER, existing: Effect.fail(failure) }, search: EDIT }],
	["edit-loaded", { answers: edit(httpMonitor()), search: EDIT }],
	["edit-post", { answers: edit(POST_MONITOR), search: editOf(POST_MONITOR) }],
	["edit-heartbeat", { answers: edit(heartbeatMonitor()), search: editOf(heartbeatMonitor()) }],
	["edit-multistep", { answers: edit(MULTISTEP_MONITOR), search: editOf(MULTISTEP_MONITOR) }],
	["edit-member", { answers: { grants: MEMBER, existing: Effect.succeed(httpMonitor()) }, search: EDIT }],
]

describe("uptime form parity", () => {
	it.each(STATES)("draws %s", async (name, state) => {
		const html = await componentHtml(
			seededUptimeForm(state.seed ?? {}),
			uptimeFormFixtureProps(ORG, state.search ?? {}, state.answers),
			uptimeFormFixtureLayer(state.answers),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
