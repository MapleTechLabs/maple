// Baselines: the Foldkit create-key dialog's HTML per state, written while it still renders.
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import * as Field from "@maple/views/ui/field"
import * as CreateKey from "../../../../page/settings/keys/create-dialog"
import * as CreateKeyView from "../../../../page/settings/keys/create-dialog-view"
import { createdMcpKey } from "../mcp/fixture-wire"

const html = (model: CreateKey.Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "dialog",
			model,
			view: CreateKeyView.view,
			viewInputs: { slotId: "dialog-popup" },
			toParentMessage: (m) => m,
		}),
	).then(Str.replaceAll(' data-starting-style=""', ""))

const steps = (model: CreateKey.Model, messages: ReadonlyArray<CreateKey.Message>) =>
	Arr.reduce(messages, model, (current, message) => CreateKey.update(current, message).model)
const opened = (kind: "mcp" | "standard", grants: ReadonlyArray<Policy.Permission>) =>
	CreateKey.open(CreateKey.init("create-key"), kind, grants).model
const named = (value: string) =>
	CreateKey.Message.GotNameMessage({ message: Field.Message.ChangedValue({ value }) })

const ADMIN = Policy.allPermissions
const MEMBER = Policy.grantsOf(["org:member"])

const STATES: ReadonlyArray<readonly [string, CreateKey.Model]> = [
	["dialog-mcp", opened("mcp", [])],
	["dialog-mcp-named", steps(opened("mcp", []), [named("Claude")])],
	["dialog-standard-admin", opened("standard", ADMIN)],
	[
		"dialog-standard-restricted",
		steps(opened("standard", ADMIN), [
			named("CI"),
			CreateKey.Message.ClickedAccessMode({ mode: "restricted" }),
		]),
	],
	[
		"dialog-standard-scoped",
		steps(opened("standard", ADMIN), [
			named("CI"),
			CreateKey.Message.ClickedAccessMode({ mode: "restricted" }),
			CreateKey.Message.ClickedAllScopes({ level: "read" }),
			CreateKey.Message.ChangedScopeFilter({ value: "a" }),
		]),
	],
	["dialog-standard-member", opened("standard", MEMBER)],
	[
		"dialog-standard-member-scoped",
		steps(opened("standard", MEMBER), [
			CreateKey.Message.ClickedAllScopes({ level: "write" }),
			CreateKey.Message.ChangedScopeFilter({ value: "zzz" }),
		]),
	],
	[
		"dialog-created",
		steps(opened("mcp", []), [
			CreateKey.Message.CompletedCreate({ kind: "mcp", result: Result.succeed(createdMcpKey()) }),
		]),
	],
	[
		"dialog-created-revealed",
		steps(opened("standard", ADMIN), [
			CreateKey.Message.CompletedCreate({
				kind: "standard",
				result: Result.succeed({
					...createdMcpKey(),
					kind: "standard",
					scopes: ["logs:read", "traces:write"],
				}),
			}),
			CreateKey.Message.ToggledSecretVisible(),
		]),
	],
]

describe("Foldkit create-key dialog baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await html(model)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
