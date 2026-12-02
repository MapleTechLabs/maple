// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Each state's HTML is held to the baseline the Foldkit dialog drew before it was removed.
import * as Policy from "@maple/domain/policy"
import * as Field from "@maple/views/kit/Field"
import { componentHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, Layer, Record as Rec } from "effect"
import { describe, expect, it } from "vitest"
import { Outbox } from "../../../outbox"
import { createdMcpKey } from "../mcp/fixture-wire"
import {
	CreateApiKey,
	type CreateKeyModel,
	type CreateKeyProps,
	grantableLevel,
	SCOPE_FAMILIES,
} from "./create-key"
import { seededCreateKeyDialog } from "./CreateKeyDialog"

const ADMIN = Policy.allPermissions
const MEMBER = Policy.grantsOf(["org:member"])
const LAYER = Layer.mergeAll(
	CreateApiKey.toLayer(() => Effect.never),
	Outbox.silent,
)

const props = (kind: "mcp" | "standard", grants: ReadonlyArray<Policy.Permission>): CreateKeyProps => ({
	id: "create-key",
	open: true,
	kind,
	grants,
})
const named = (value: string) => ({ name: Field.changedValue(Field.init(), value) })
/** Every family at `level`, or the most of it `grants` allow, as "All read" / "All write" set them. */
const allAt = (level: "read" | "write", grants: ReadonlyArray<Policy.Permission>) =>
	Rec.fromEntries(
		Arr.map(SCOPE_FAMILIES, (family) => [family.id, grantableLevel({ grants }, family, level)]),
	)

const STATES: ReadonlyArray<readonly [string, CreateKeyProps, Partial<CreateKeyModel>]> = [
	["dialog-mcp", props("mcp", []), {}],
	["dialog-mcp-named", props("mcp", []), named("Claude")],
	["dialog-standard-admin", props("standard", ADMIN), {}],
	["dialog-standard-restricted", props("standard", ADMIN), { ...named("CI"), accessMode: "restricted" }],
	[
		"dialog-standard-scoped",
		props("standard", ADMIN),
		{ ...named("CI"), accessMode: "restricted", scopeLevels: allAt("read", ADMIN), scopeFilter: "a" },
	],
	["dialog-standard-member", props("standard", MEMBER), {}],
	[
		"dialog-standard-member-scoped",
		props("standard", MEMBER),
		{ scopeLevels: allAt("write", MEMBER), scopeFilter: "zzz" },
	],
	["dialog-created", props("mcp", []), { created: createdMcpKey() }],
	[
		"dialog-created-revealed",
		props("standard", ADMIN),
		{
			created: { ...createdMcpKey(), kind: "standard", scopes: ["logs:read", "traces:write"] },
			isSecretVisible: true,
		},
	],
]

describe("create-key dialog parity", () => {
	it.each(STATES)("%s", async (name, given, seed) => {
		await expect(await componentHtml(seededCreateKeyDialog(seed), given, LAYER)).toMatchFileSnapshot(
			`__parity__/${name}.html`,
		)
	})
})
