// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit editor's scene tests on the native page: the form, its preview and saving.
import { Component } from "effect/ui"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { SaveIngestRule } from "./commands"
import { specOf } from "./form"
import { IngestRuleMessage as Msg } from "./model"
import { recordsOf, runPreview } from "./preview"
import {
	argsOf,
	button,
	combobox,
	edit,
	given,
	log,
	logs,
	queryArgs,
	run,
	story,
	text,
	textbox,
} from "./scene"
import { TEMPLATES } from "./templates"

const SAMPLES = logs([
	log("DEBUG", "cache warm"),
	log("DEBUG", "retrying"),
	log("INFO", "order placed by ana@example.com"),
	log("ERROR", "payment failed"),
])
const fresh = (template: string) => ({ search: { template } })

describe("ingest rule editor", () => {
	it("a new rule reads recent logs for the preview", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					expect(queryArgs(s, "samples")).toMatchObject({ signal: "logs", service: "" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an empty drop rule lists what is missing and cannot be created", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given()
					v.expect(text("give the rule a name")).toExist()
					v.expect(text("a drop rule needs at least one condition")).toExist()
					v.expect(button("Create rule")).toHaveAttribute("disabled", "")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a template fills the form and is ready to save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(fresh("drop-debug-logs"))
					v.expect(textbox("Name")).toHaveValue("Drop debug logs")
					v.expect(text("Ready to save")).toExist()
					v.expect(button("Create rule")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("changing a condition's field shows the first operator that field allows", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const before = yield* given(fresh("drop-debug-logs"))
					before.expect(combobox("Condition 1 operator")).toHaveText("is below")
					const s = yield* story(fresh("drop-debug-logs"))
					const counted = queryArgs(s, "estimate")
					edit(s, Msg.ChangedConditionField({ id: 1, field: "body" }))
					// The edit asks for a fresh 24 hour count.
					expect(queryArgs(s, "estimate")).not.toEqual(counted)
					const v = yield* given({ ...fresh("drop-debug-logs"), model: s.model })
					v.expect(combobox("Condition 1 field")).toHaveText("body")
					v.expect(combobox("Condition 1 operator")).toHaveText("is")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the preview counts the sample records the rule would drop", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({ ...fresh("drop-debug-logs"), samples: SAMPLES })
					v.expect(text("Would drop 2 of 4 (50%)")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a redact preview shows the replaced text", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({ ...fresh("redact-pii"), samples: SAMPLES })
					v.expect(text("Would redact 1 of 4 (25%)")).toExist()
					v.expect(text("[REDACTED:email]")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a parse preview shows extracted fields, and failures first", async () => {
		const rows = logs([log("", '{"level":"warn","order":{"id":7}}'), log("", "{not json")])
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({ ...fresh("parse-json-logs"), samples: rows })
					v.expect(text("Would parse 2 of 2; 1 fail (50%)")).toExist()
					v.expect(text("json: not valid JSON")).toExist()
					v.expect(text("order.id")).toExist()
					v.expect(text("WARN (13)")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		// The broken line arrives second but is listed first.
		const preview = runPreview(specOf(TEMPLATES["parse-json-logs"].draft), recordsOf(rows)).rows
		expect(Arr.map(preview, (row) => (row._tag === "parsed" ? row.failure : row._tag))).toEqual([
			"json: not valid JSON",
			null,
		])
	})

	it("a parsed field named like an Object method still shows", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({
						...fresh("parse-json-logs"),
						samples: logs([log("", '{"constructor":"x","toString":"y"}')]),
					})
					v.expect(text("constructor")).toExist()
					v.expect(text("toString")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a parsed value that only changes type still shows", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({
						...fresh("parse-json-logs"),
						samples: logs([{ ...log("", '{"status":200}'), logAttributes: { status: "200" } }]),
					})
					v.expect(text("status")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("switching to parse limits the rule to logs and adds a JSON step", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh("redact-pii"))
					edit(s, Msg.PickedAction({ actionType: "parse" }))
					expect(s.model.draft?.signals).toEqual(["logs"])
					const v = yield* given({ ...fresh("redact-pii"), model: s.model })
					v.expect(combobox("Step 1 kind")).toHaveText("JSON")
					v.expect(button("Move step 1 up")).toHaveAttribute("disabled", "")
					v.expect(text("Ready to save")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a step reading an attribute asks for its key beside the prefix", async () => {
		const stepId = TEMPLATES["parse-json-logs"].draft.steps[0]?.id ?? 0
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh("parse-json-logs"))
					edit(s, Msg.ChangedStepSource({ id: stepId, source: "attribute" }))
					const v = yield* given({ ...fresh("parse-json-logs"), model: s.model })
					v.expect(textbox("Step 1 attribute key")).toExist()
					v.expect(textbox("Step 1 key prefix")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("leaving parse gives back the signals it narrowed to logs", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh("redact-pii"))
					edit(
						edit(s, Msg.PickedAction({ actionType: "parse" })),
						Msg.PickedAction({ actionType: "redact" }),
					)
					expect(s.model.draft?.signals).toEqual(["traces", "logs"])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("changing a step's kind replaces an untouched example but keeps typed patterns", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					edit(edit(s, Msg.PickedAction({ actionType: "parse" })), Msg.AddedStep({ kind: "grok" }))
					const grokId = s.model.draft?.steps[1]?.id ?? 0
					edit(s, Msg.ChangedStepKind({ id: grokId, kind: "regex" }))
					expect(s.model.draft?.steps[1]?.pattern).toBe("")
					edit(
						edit(s, Msg.ChangedStepText({ id: grokId, part: "pattern", value: "(?<a>x)" })),
						Msg.ChangedStepKind({ id: grokId, kind: "grok" }),
					)
					expect(s.model.draft?.steps[1]?.pattern).toBe("(?<a>x)")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("hashing warns that it is pseudonymization", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given(fresh("hash-user-ids"))
					v.expect(text("Hashing is pseudonymization")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("saving posts the rule and returns to the ingestion tab", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(fresh("drop-debug-logs"))
					s.send(Msg.ClickedSave()).expectExact(SaveIngestRule)
					expect(argsOf(s)).toMatchObject({
						editingId: null,
						payload: {
							name: "Drop debug logs",
							enabled: true,
							signals: ["logs"],
							conditions: [{ field: "severity", op: "lt", value: "info" }],
							action: { type: "drop", keep_percent: 0 },
						},
					})
					s.resolve(SaveIngestRule, Msg.SucceededSave()).expectExact(Navigate)
					expect(argsOf(s)).toEqual({
						url: "/settings/ingestion",
						isReplace: false,
						toast: {
							type: "success",
							title: "Ingest rule created",
							description: "Applies to new data within 30 seconds.",
						},
					})
					s.resolve(Navigate, Component.noop)
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
