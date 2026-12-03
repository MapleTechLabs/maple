// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { PlanetScaleCostStatus } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { button, link, run, text } from "../scene"
import { StepEvents } from "./parts"
import { AddPlanetScaleCostSource, PlanetScaleStepNoDeps } from "./PlanetScaleStep"

const textbox = HtmlLocator.role("textbox")

const status = (organization: string | null, invoiceAccess = true, added = false) =>
	new PlanetScaleCostStatus({ organization, invoiceAccess, added })

const step = () => HtmlScene.make(PlanetScaleStepNoDeps, { orgId: "org_acme", open: true, opening: 1 })

/** The step with `acme` ready, its add sent and refused with `error`, and the connection read again. */
const refused = (
	error: Readonly<{ message: string; needsReconnect: boolean }>,
	after: PlanetScaleCostStatus,
) =>
	Effect.gen(function* () {
		const s = yield* step()
		s.loaded("status", status("acme"))
		s.click(button("Add source")).expectExact(AddPlanetScaleCostSource)
		s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
		s.resolve(AddPlanetScaleCostSource, { _tag: "FailedAdd", error })
		s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
		// A refusal reads the connection again: what the step showed may be what was refused.
		s.expect(text("Reading the PlanetScale connection")).toExist()
		s.loaded("status", after)
		return s
	})

describe("the PlanetScale step", () => {
	it("adds the organization of the connection the org already has, with nothing typed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					// The step reads the org's connection before it offers anything.
					s.expect(text("Add PlanetScale")).toExist()
					s.expect(text("Reading the PlanetScale connection")).toExist()
					s.expect(button("Add source")).toBeAbsent()
					s.loaded("status", status("acme"))
					s.expect(text("acme", true)).toExist()
					s.expect(text("spreads each invoice line evenly over the days its branch ran")).toExist()
					// It reads through the connection: there is no token, id or organization to type.
					s.expect(textbox).toBeAbsent()
					s.expect(text("Nothing is pasted")).toExist()
					s.expect(button("Back")).toExist()
					// The add names the organization the step showed.
					s.click(button("Add source")).expectExact(AddPlanetScaleCostSource)
					expect(s.pending[0]?.command.args).toEqual({ organization: "acme" })
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					// Back waits while it saves.
					s.expect(button("Back")).toHaveAttribute("disabled")
					s.resolve(AddPlanetScaleCostSource, { _tag: "SucceededAdd" })
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "PlanetScale added",
							description: "The first sync runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a connection that cannot read invoices says to reconnect; none says to connect; a failed read asks again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					// Authorized before Maple asked for invoices: the organization is known, the access is not.
					const stale = yield* step()
					stale.loaded("status", status("acme", false))
					stale.expect(text("acme", true)).toExist()
					stale.expect(text("Reconnect PlanetScale to grant access to invoices")).toExist()
					// The way on is the existing PlanetScale connection, not this dialog.
					stale
						.expect(link("Reconnect PlanetScale"))
						.toHaveAttribute("href", "/integrations?integration=planetscale")
					stale.expect(button("Add source")).toBeAbsent()

					const none = yield* step()
					none.loaded("status", status(null, false))
					none.expect(text("PlanetScale is not connected yet")).toExist()
					none.expect(link("Connect PlanetScale")).toHaveAttribute(
						"href",
						"/sources/new?integration=planetscale",
					)
					none.expect(button("Add source")).toBeAbsent()

					const failed = yield* step()
					failed.loadFailed("status", toLoadFailure("The connection could not be read"))
					failed.expect(button("Add source")).toBeAbsent()
					failed.click(button("Try again")).expectNone()
					failed.expect(text("Reading the PlanetScale connection")).toExist()
					failed.keepPending("status")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused add stays with its reason, and links to the connection only when a reconnect fixes it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					// PlanetScale answered 403 to a grant whose stored scopes did not say: only a reconnect helps.
					const reconnect = yield* refused(
						{
							message: "Reconnect PlanetScale to grant Maple access to invoices.",
							needsReconnect: true,
						},
						status("acme"),
					)
					reconnect
						.expect(text("Reconnect PlanetScale to grant Maple access to invoices."))
						.toExist()
					reconnect
						.expect(link("Reconnect PlanetScale"))
						.toHaveAttribute("href", "/integrations?integration=planetscale")
					// The organization is still there to add once that is done.
					reconnect.expect(button("Add source")).toHaveAttribute("disabled", false)

					// An outage is not the connection's to fix: the reason shows, with no link away.
					const outage = yield* refused(
						{ message: "PlanetScale did not answer the invoice request.", needsReconnect: false },
						status("acme"),
					)
					outage.expect(text("PlanetScale did not answer the invoice request.")).toExist()
					outage.expect(link("Reconnect PlanetScale")).toBeAbsent()

					// Bound to another organization meanwhile: the step shows that one, and a retry sends it.
					const changed = {
						message: "The PlanetScale connection now reads another organization (beta).",
						needsReconnect: false,
					}
					const rebound = yield* refused(changed, status("beta"))
					rebound.expect(text("beta", true)).toExist()
					rebound.expect(text("acme", true)).toBeAbsent()
					rebound.expect(text(changed.message)).toExist()
					rebound.click(button("Add source")).expectExact(AddPlanetScaleCostSource)
					expect(rebound.pending[0]?.command.args).toEqual({ organization: "beta" })
					rebound.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					rebound.resolve(AddPlanetScaleCostSource, { _tag: "SucceededAdd" })
					rebound.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "PlanetScale added",
							description: "The first sync runs within a few minutes.",
						}),
					)

					// Disconnected meanwhile: nothing is left to add, and the step says to connect.
					const gone = yield* refused(changed, status(null, false))
					gone.expect(link("Connect PlanetScale")).toExist()
					gone.expect(button("Add source")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})
