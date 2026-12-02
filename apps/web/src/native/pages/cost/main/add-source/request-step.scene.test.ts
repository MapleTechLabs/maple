// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { button, run, text } from "../scene"
import { RequestStepEvents, RequestStepNoDeps, SendCostSourceRequest } from "./RequestStep"

const PROVIDER = Locator.attr("id", "cost-request-subject")
const NOTE = Locator.attr("id", "cost-request-note")
const alert = HtmlLocator.role("alert")

const step = (subject = "") =>
	HtmlScene.make(RequestStepNoDeps, { orgId: "org_acme", open: true, opening: 1, subject })

describe("the request step", () => {
	it("opens on the search that found nothing, trimmed, ready to send", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step(" Hetzner ")
					s.expect(text("Request a provider")).toExist()
					s.expect(PROVIDER).toHaveValue("Hetzner")
					s.expect(button("Send request")).toHaveAttribute("disabled", false)
					// Back returns to the providers; the page keeps the search as it was left.
					s.click(button("Back")).emitted(RequestStepEvents.ClickedBack())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("sends the provider and note trimmed as a cost source request, then closes with a thanks", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					// Nothing typed sends nothing.
					s.expect(button("Send request")).toHaveAttribute("disabled")
					// A name the request would refuse is never sent.
					s.type(PROVIDER, Str.repeat(81)("a"))
					s.click(button("Send request")).expectNone()
					s.expect(alert).toHaveText("Use a shorter name.")
					s.type(PROVIDER, "  Datadog ")
					s.type(NOTE, "  per monitor  ")
					s.click(button("Send request")).expectExact(SendCostSourceRequest)
					expect(s.pending[0]?.command.args).toEqual({ subject: "Datadog", note: "per monitor" })
					s.emitted(RequestStepEvents.ChangedSaving({ isSaving: true }))
					// A second submit while the first is in flight sends nothing more, and Back waits.
					s.expect(button("Back")).toHaveAttribute("disabled")
					s.resolve(SendCostSourceRequest, {
						_tag: "FailedSend",
						message: "Try again in a few seconds.",
					})
					s.emitted(RequestStepEvents.ChangedSaving({ isSaving: false }))
					s.expect(alert).toHaveText("Try again in a few seconds.")
					// The provider stays as typed for the next try.
					s.expect(PROVIDER).toHaveValue("  Datadog ")
					s.click(button("Send request")).expectExact(SendCostSourceRequest)
					s.emitted(RequestStepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(SendCostSourceRequest, { _tag: "SucceededSend" })
					s.emitted(RequestStepEvents.ChangedSaving({ isSaving: false }), RequestStepEvents.Sent())
				}),
			),
		).resolves.toBeUndefined()
	})
})
