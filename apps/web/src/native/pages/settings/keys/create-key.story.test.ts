// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { createdMcpKey } from "../mcp/fixture-wire"
import {
	CreateApiKey,
	CreateKeyEvents,
	CreateKeyMessage,
	type CreateKeyProps,
	TrackKeyCreated,
} from "./create-key"
import { CreateKeyDialog } from "./CreateKeyDialog"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const FAILURE = toLoadFailure(new Error("Quota"))
const ADMIN = Policy.allPermissions
const MEMBER = Policy.grantsOf(["org:member"])
const props = (kind: "mcp" | "standard", grants: ReadonlyArray<Policy.Permission>): CreateKeyProps => ({
	id: "create-key",
	open: true,
	kind,
	grants,
})

describe("create-key dialog", () => {
	it("Create stays blocked until the key has a name, then posts the restricted scopes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CreateKeyDialog, props("standard", ADMIN))
				s.send(CreateKeyMessage.ClickedCreate()).expectNone()
				s.send(CreateKeyMessage.ChangedName({ value: " Grafana " }))
				s.send(CreateKeyMessage.ClickedAccessMode({ mode: "restricted" }))
				// Restricted with no family picked is blocked too.
				s.send(CreateKeyMessage.ClickedCreate()).expectNone()
				s.send(CreateKeyMessage.ClickedScopeLevel({ family: "dashboards", level: "read" }))
				s.send(CreateKeyMessage.ClickedCreate()).expectExact(CreateApiKey)
				expect(s.pending[0]?.command.args).toMatchObject({
					kind: "standard",
					payload: { name: "Grafana", kind: "standard", scopes: ["dashboards:read"] },
				})
				s.resolve(CreateApiKey, CreateKeyMessage.FailedCreate({ kind: "standard", failure: FAILURE }))
				s.emitted(
					CreateKeyEvents.FailedCreate({
						title: "Couldn't create API key",
						description: FAILURE.message,
					}),
				)
			}),
		))

	it("a member starts restricted, cannot pick full access, and gets only the levels their role grants", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CreateKeyDialog, props("standard", MEMBER))
				s.send(CreateKeyMessage.ClickedAccessMode({ mode: "full" }))
				assert.strictEqual(s.model.accessMode, null)
				s.send(CreateKeyMessage.ClickedScopeLevel({ family: "api_keys", level: "write" }))
				assert.deepStrictEqual(s.model.scopeLevels, {})
			}),
		))

	it("Escape mid-create keeps the create in flight; the secret still lands and no second create starts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CreateKeyDialog, props("mcp", []))
				s.send(CreateKeyMessage.ChangedName({ value: "Claude" }))
				s.send(CreateKeyMessage.ClickedCreate()).expectExact(CreateApiKey)
				s.keepPending(CreateApiKey)
				s.send(CreateKeyMessage.RequestedClose()).emitted(CreateKeyEvents.RequestedClose())
				assert.strictEqual(s.model.name.value, "")
				s.props((current) => ({ ...current, open: false }))
				s.props((current) => ({ ...current, open: true }))
				s.send(CreateKeyMessage.ChangedName({ value: "Again" }))
				s.send(CreateKeyMessage.ClickedCreate()).expectExact(CreateApiKey)
				s.resolve(
					CreateApiKey,
					CreateKeyMessage.SucceededCreate({ kind: "mcp", created: createdMcpKey() }),
				)
				s.emitted(CreateKeyEvents.CreatedKey({ secret: createdMcpKey().secret }))
				assert.strictEqual(s.model.created?.secret, createdMcpKey().secret)
				s.expectExact(TrackKeyCreated)
				assert.deepStrictEqual(s.pending[0]?.command.args, { kind: "mcp", access: "full" })
				s.resolve(TrackKeyCreated, CreateKeyMessage.TrackedKeyCreated())
			}),
		))

	it("a refused create tells the owner, named for the key's kind", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(CreateKeyDialog, props("standard", ADMIN))
				s.send(CreateKeyMessage.ChangedName({ value: "CI" }))
				s.send(CreateKeyMessage.ClickedCreate())
				s.resolve(CreateApiKey, CreateKeyMessage.FailedCreate({ kind: "standard", failure: FAILURE }))
				s.emitted(
					CreateKeyEvents.FailedCreate({
						title: "Couldn't create API key",
						description: FAILURE.message,
					}),
				)
				assert.strictEqual(s.model.isCreating, false)
			}),
		))
})
