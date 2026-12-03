// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { COST_PROVIDERS, type CredentialProvider } from "../../shared/providers"
import { button, link, run, text } from "../scene"
import { CredentialStepNoDeps, SaveCostCredential } from "./CredentialStep"
import { StepEvents } from "./parts"

const FIELD = Locator.attr("id", "cost-source-credential")
const alert = HtmlLocator.role("alert")

const form = (provider: CredentialProvider, isReplacing = false) =>
	HtmlScene.make(CredentialStepNoDeps, { orgId: "org_acme", open: true, opening: 1, provider, isReplacing })

describe("the credential step", () => {
	// The tracer exports a Command's args named like an id (`...Id`) and redacts the rest by default:
	// the save's secret must travel under neither road, and no event of the step carries it.
	it.each(["openrouter", "cloudflare", "anthropic", "openai", "morph"] as const)(
		"saving a %s credential sends it under no arg the tracer exports",
		async (provider) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* form(provider)
						s.type(FIELD, "secret-0f1e2d3c4b5a")
						s.click(button("Add source")).expectExact(SaveCostCredential)
						const args = s.pending[0]?.command.args ?? {}
						expect(Arr.filter(Rec.keys(args), Str.endsWith("Id"))).toEqual([])
						expect(args).toEqual({ provider, secret: "secret-0f1e2d3c4b5a" })
						s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
						s.resolve(SaveCostCredential, { _tag: "SucceededSave" })
						s.emitted(
							StepEvents.ChangedSaving({ isSaving: false }),
							StepEvents.Added({
								title: `${COST_PROVIDERS[provider].name} added`,
								description: "The first sync runs within a few minutes.",
							}),
						)
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it("a saved key is sent trimmed; a refusal stays under the field until the key changes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* form("openrouter")
					s.expect(text("Add OpenRouter")).toExist()
					s.expect(text("Management key")).toExist()
					s.expect(link("Management keys")).toHaveAttribute(
						"href",
						"https://openrouter.ai/settings/management-keys",
					)
					// Nothing typed: there is nothing to save yet.
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.expect(button("Back")).toExist()
					// A key the request would refuse to carry is never sent, and the field says why.
					s.type(FIELD, `sk-or-v1-${Str.repeat(300)("a")}`)
					s.click(button("Add source")).expectNone()
					s.expect(alert).toHaveText("That is too long to be an OpenRouter key.")
					s.type(FIELD, "  sk-or-v1-regular-key-0123456789  ")
					s.expect(alert).toBeAbsent()
					s.click(button("Add source")).expectExact(SaveCostCredential)
					expect(s.pending[0]?.command.args).toEqual({
						provider: "openrouter",
						secret: "sk-or-v1-regular-key-0123456789",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					// A second submit while the first is in flight sends nothing more.
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.resolve(SaveCostCredential, {
						_tag: "FailedSave",
						message: "This is a regular API key. Reading spend needs a management key.",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					s.expect(alert).toHaveText(
						"This is a regular API key. Reading spend needs a management key.",
					)
					s.type(FIELD, "sk-or-v1-management-key-0123456789")
					s.expect(alert).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a saved key says when the sync runs: the first for a new source, the next for a replaced key", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* form("openrouter")
					s.type(FIELD, "sk-or-v1-management-key-0123456789")
					s.click(button("Add source")).expectExact(SaveCostCredential)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(SaveCostCredential, { _tag: "SucceededSave" })
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "OpenRouter added",
							description: "The first sync runs within a few minutes.",
						}),
					)
					// Replace opens the key form with no providers to go back to.
					const r = yield* form("openrouter", true)
					r.expect(text("Replace the OpenRouter key")).toExist()
					r.expect(button("Back")).toBeAbsent()
					r.type(FIELD, "sk-or-v1-management-key-0123456789")
					r.click(button("Replace key")).expectExact(SaveCostCredential)
					r.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					r.resolve(SaveCostCredential, { _tag: "SucceededSave" })
					r.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "OpenRouter key replaced",
							description: "The next sync runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Cloudflare is added by pasting an API token, and a refused one says why under the field", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* form("cloudflare")
					s.expect(text("Add Cloudflare")).toExist()
					s.expect(text("API token")).toExist()
					// The link opens Cloudflare's form with Billing: Read as its one permission.
					s.expect(link("Create a token with only Billing: Read")).toHaveAttribute(
						"href",
						"https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22billing%22%2C%22type%22%3A%22read%22%7D%5D&name=Maple%20cost%20source%20%28billing%20read%29&accountId=*&zoneId=all",
					)
					// What is left to do there: the template starts on all accounts.
					s.expect(text("Under Account Resources pick the one account")).toExist()
					s.expect(text("refuses a token it finds can read more than billing")).toExist()
					s.expect(text("Management key")).toBeAbsent()
					s.expect(button("Add source")).toHaveAttribute("disabled")
					s.type(FIELD, `cfut_${Str.repeat(300)("a")}`)
					s.click(button("Add source")).expectNone()
					s.expect(alert).toHaveText("That is too long to be a Cloudflare API token.")
					s.type(FIELD, "  cfut_0123456789abcdefghij0123456789  ")
					s.click(button("Add source")).expectExact(SaveCostCredential)
					expect(s.pending[0]?.command.args).toEqual({
						provider: "cloudflare",
						secret: "cfut_0123456789abcdefghij0123456789",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(SaveCostCredential, {
						_tag: "FailedSave",
						message: "This token can read 3 accounts. Create one limited to a single account.",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					s.expect(alert).toHaveText(
						"This token can read 3 accounts. Create one limited to a single account.",
					)
					s.click(button("Add source")).expectExact(SaveCostCredential)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(SaveCostCredential, { _tag: "SucceededSave" })
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "Cloudflare added",
							description: "The first sync runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it.each([
		{
			provider: "anthropic",
			name: "Anthropic",
			href: "https://platform.claude.com/settings/admin-keys",
			key: "sk-ant-admin01-0123456789abcdef",
		},
		{
			provider: "openai",
			name: "OpenAI",
			href: "https://platform.openai.com/settings/organization/admin-keys",
			key: "sk-admin-0123456789abcdef",
		},
	] as const)(
		"$name is added by pasting an Admin API key, and the dialog says what that key can do",
		async ({ provider, name, href, key }) => {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* form(provider)
						s.expect(text(`Add ${name}`)).toExist()
						s.expect(text("Admin API key")).toExist()
						s.expect(link("Admin keys")).toHaveAttribute("href", href)
						// Neither vendor has a read-only admin key, so the reader is told before pasting one.
						s.expect(text("this one can also manage your organization")).toExist()
						s.type(FIELD, ` ${key} `)
						s.click(button("Add source")).expectExact(SaveCostCredential)
						expect(s.pending[0]?.command.args).toEqual({ provider, secret: key })
						s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
						s.resolve(SaveCostCredential, { _tag: "SucceededSave" })
						s.emitted(
							StepEvents.ChangedSaving({ isSaving: false }),
							StepEvents.Added({
								title: `${name} added`,
								description: "The first sync runs within a few minutes.",
							}),
						)
					}),
				),
			).resolves.toBeUndefined()
		},
	)

	it("Back and closing wait for a save in flight, and the step says nothing of the key it sent", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* form("morph")
					s.click(button("Back")).emitted(StepEvents.ClickedBack())
					s.type(FIELD, "sk-0123456789abcdefghij0123456789")
					s.click(button("Add source")).expectExact(SaveCostCredential)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.expect(button("Back")).toHaveAttribute("disabled")
					s.resolve(SaveCostCredential, {
						_tag: "FailedSave",
						message: "Morph rejected this key. Create one at morphllm.com/dashboard/api-keys.",
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
				}),
			),
		).resolves.toBeUndefined()
	})
})
