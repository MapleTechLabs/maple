// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { VercelCostStatus } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { button, link, run, text } from "../scene"
import { StepEvents } from "./parts"
import { AddVercelCostSource, VercelStepNoDeps } from "./VercelStep"

const alert = HtmlLocator.role("alert")
const TEAM = { id: "team_1", name: "Acme Inc", slug: "acme" }

const status = (over: Partial<ConstructorParameters<typeof VercelCostStatus>[0]> = {}) =>
	new VercelCostStatus({ team: TEAM, authFailed: false, added: false, ...over })

const props = (opening = 1) => ({ orgId: "org_acme", open: true, opening })

const step = () => HtmlScene.make(VercelStepNoDeps, props())

const ROLE_REASON =
	"This Vercel token's role cannot read the team's billing. Use a token from an Owner, Member, Developer, Security, Billing or Enterprise Viewer role."

describe("the Vercel step", () => {
	it("reads the org's connection and adds its team with one click", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.expect(text("Add Vercel")).toExist()
					s.expect(text("Reading the Vercel connection")).toExist()
					// Nothing to add until the connection is known.
					s.expect(button("Add source")).toBeAbsent()
					s.loaded("status", status())
					s.expect(text("Acme Inc")).toExist()
					s.expect(text("acme", true)).toExist()
					s.expect(
						text("Owner, Member, Developer, Security, Billing or Enterprise Viewer role"),
					).toExist()
					// The add names the team on show: another one connected since is refused, not added.
					s.click(button("Add source")).expectExact(AddVercelCostSource)
					expect(s.pending[0]?.command.args).toEqual({ teamId: "team_1" })
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					// Back waits for the add in flight.
					s.expect(button("Back")).toHaveAttribute("disabled")
					s.resolve(AddVercelCostSource, { _tag: "SucceededAdd" })
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "Vercel added",
							description: "The first sync runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org with no Vercel team is sent to connect one, and a rejected token to its connection", async () => {
		const cases = [
			{
				given: status({ team: null }),
				shows: "No Vercel team is connected yet",
				way: link("Connect Vercel"),
			},
			{
				given: status({ authFailed: true }),
				shows: "Vercel rejected this team's token",
				way: link("Open the Vercel connection"),
			},
			// A team that is a source already and lost its token: the dialog says how to repair it.
			{
				given: status({ added: true, authFailed: true }),
				shows: "its cost has stopped syncing",
				way: link("Open the Vercel connection"),
			},
			// Added by someone else since the page's list was read: said, with nothing to add twice.
			{ given: status({ added: true }), shows: "Already added", way: null },
		]
		await expect(
			run(
				Effect.forEach(
					cases,
					(entry) =>
						Effect.gen(function* () {
							const s = yield* step()
							s.loaded("status", entry.given)
							s.expect(text(entry.shows)).toExist()
							s.expect(button("Add source")).toBeAbsent()
							if (entry.way !== null) s.expect(entry.way).toExist()
						}),
					{ discard: true },
				),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("status", status({ team: null }))
					s.expect(link("Connect Vercel")).toHaveAttribute(
						"href",
						"/sources/new?integration=vercel",
					)
					const r = yield* step()
					r.loaded("status", status({ authFailed: true }))
					r.expect(link("Open the Vercel connection")).toHaveAttribute(
						"href",
						"/integrations?integration=vercel",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an add Vercel refuses stays in the step with the reason, and the same click asks again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("status", status())
					s.click(button("Add source")).expectExact(AddVercelCostSource)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddVercelCostSource, {
						_tag: "FailedAdd",
						message: ROLE_REASON,
						isConnectionChanged: false,
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					s.expect(text(ROLE_REASON)).toExist()
					// The refusal is about the token, which is replaced on the connection.
					s.expect(link("Open the Vercel connection")).toHaveAttribute(
						"href",
						"/integrations?integration=vercel",
					)
					s.expect(button("Add source")).toHaveAttribute("disabled", false)
					s.click(button("Back")).emitted(StepEvents.ClickedBack())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an add refused because the connection changed shows the team connected now, and adds that one", async () => {
		const reason =
			"The Vercel connection now reads another team (beta). Check the team shown, then add it again."
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("status", status())
					s.click(button("Add source")).expectExact(AddVercelCostSource)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddVercelCostSource, {
						_tag: "FailedAdd",
						message: reason,
						isConnectionChanged: true,
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					// The team on show is no longer the one connected: the connection is read again.
					s.expect(text("Reading the Vercel connection")).toExist()
					s.expect(button("Add source")).toBeAbsent()
					s.loaded("status", status({ team: { id: "team_2", name: "Beta Inc", slug: "beta" } }))
					s.expect(text("Beta Inc")).toExist()
					s.expect(text("Acme Inc")).toBeAbsent()
					s.expect(text(reason)).toExist()
					// The next click adds the team that is shown now.
					s.click(button("Add source")).expectExact(AddVercelCostSource)
					expect(s.pending[0]?.command.args).toEqual({ teamId: "team_2" })
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddVercelCostSource, { _tag: "SucceededAdd" })
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "Vercel added",
							description: "The first sync runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("reads the connection anew each time it opens, and a failed read says so and asks again on Try again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("status", status({ team: null }))
					// Back to the providers and in again, after connecting a team in another tab.
					s.props(props(2))
					s.expect(text("Reading the Vercel connection")).toExist()
					s.expect(text("No Vercel team is connected yet")).toBeAbsent()
					s.expect(link("Connect Vercel")).toBeAbsent()
					// A new read that fails says so: the old answer does not stand in for it.
					s.loadFailed("status", toLoadFailure("unreachable"))
					s.expect(alert).toExist()
					s.expect(text("No Vercel team is connected yet")).toBeAbsent()
					s.expect(button("Add source")).toBeAbsent()
					// Try again reads it again, and shows the read in flight in place of the old error.
					s.click(button("Try again")).expectNone()
					s.expect(text("Reading the Vercel connection")).toExist()
					s.expect(alert).toBeAbsent()
					s.keepPending("status")
				}),
			),
		).resolves.toBeUndefined()
	})
})
