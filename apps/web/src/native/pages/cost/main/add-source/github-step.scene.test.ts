// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { GithubCostInstallations } from "@maple/domain/http"
import { VcsInstallationId } from "@maple/domain/vcs"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { button, link, run, text } from "../scene"
import { AddGithubCostSource, GithubStepNoDeps } from "./GithubStep"
import { StepEvents } from "./parts"

const GITHUB_LABS = Schema.decodeSync(VcsInstallationId)("0190f2b3-0000-4000-8000-00000000e062")
const alert = HtmlLocator.role("alert")

/** An organization that is a source, one that can be added, a user account and a suspended one. */
const INSTALLATIONS = Schema.decodeSync(GithubCostInstallations)({
	installations: [
		{
			installationId: "0190f2b3-0000-4000-8000-00000000e061",
			accountLogin: "example-org",
			state: "added",
			settingsUrl: "https://github.com/organizations/example-org/settings/installations/1000001",
		},
		{
			installationId: GITHUB_LABS,
			accountLogin: "example-labs",
			state: "available",
			settingsUrl: "https://github.com/organizations/example-labs/settings/installations/1000002",
		},
		{
			installationId: "0190f2b3-0000-4000-8000-00000000e063",
			accountLogin: "example-user",
			state: "user_account",
			settingsUrl: "https://github.com/settings/installations/1000003",
		},
		{
			installationId: "0190f2b3-0000-4000-8000-00000000e064",
			accountLogin: "example-archive",
			state: "inactive",
			settingsUrl: "https://github.com/organizations/example-archive/settings/installations/1000004",
		},
	],
})

const step = () => HtmlScene.make(GithubStepNoDeps, { orgId: "org_acme", open: true, opening: 1 })

describe("the GitHub step", () => {
	it("lists the org's installations: one to add, one added, and why the others cannot be", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.expect(text("Add GitHub")).toExist()
					s.expect(text("Reading your GitHub organizations")).toExist()
					// While the read is in flight the footer offers only Back.
					s.expect(link("Connect GitHub")).toBeAbsent()
					s.loaded("installations", INSTALLATIONS)
					s.expect(button("Add example-labs")).toHaveAttribute("disabled", false)
					// The organization that is a source already has nothing to click.
					s.expect(text("Added", true)).toExist()
					s.expect(button("Add example-org")).toBeAbsent()
					s.expect(text("Only organization accounts have a billing report.")).toExist()
					s.expect(button("Add example-user")).toBeAbsent()
					s.expect(text("Suspended or removed in GitHub. Reconnect it first.")).toExist()
					s.expect(link("Connect it to Maple")).toHaveAttribute(
						"href",
						"/sources/new?integration=github",
					)
					s.expect(button("Back")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with no installation the step leads to the GitHub connect flow", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("installations", new GithubCostInstallations({ installations: [] }))
					s.expect(text("No GitHub organization is connected to Maple yet")).toExist()
					// The way on is the step's primary action, in the footer beside Back.
					s.expect(link("Connect GitHub")).toHaveAttribute(
						"href",
						"/sources/new?integration=github",
					)
					s.expect(button("Back")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a list that could not be read says so, and can be asked for again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loadFailed("installations", toLoadFailure("unreachable"))
					s.expect(alert).toExist()
					s.click(button("Try again")).expectNone()
					s.expect(text("Reading your GitHub organizations")).toExist()
					s.loaded("installations", INSTALLATIONS)
					s.expect(button("Add example-labs")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused add stays in the dialog with the reason and the settings link; an accepted one closes it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* step()
					s.loaded("installations", INSTALLATIONS)
					s.click(button("Add example-labs")).expectExact(AddGithubCostSource)
					expect(s.pending[0]?.command.args).toEqual({ installationId: GITHUB_LABS })
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					// A second click while the first add is in flight sends nothing more.
					s.expect(button("Add example-labs")).toHaveAttribute("disabled")
					s.resolve(AddGithubCostSource, {
						_tag: "FailedAdd",
						refusal: {
							installationId: GITHUB_LABS,
							message: "GitHub has not granted Maple access to billing yet.",
							needsPermission: true,
						},
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					s.expect(text("GitHub has not granted Maple access to billing yet.")).toExist()
					s.expect(link("Open the GitHub App settings")).toHaveAttribute(
						"href",
						"https://github.com/organizations/example-labs/settings/installations/1000002",
					)
					s.expect(button("Add example-labs")).toHaveAttribute("disabled", false)
					// Trying again takes the old reason away while GitHub is asked.
					s.click(button("Add example-labs")).expectExact(AddGithubCostSource)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.expect(alert).toBeAbsent()
					// A failure the organization cannot fix in GitHub (an outage) says so without the link.
					s.resolve(AddGithubCostSource, {
						_tag: "FailedAdd",
						refusal: {
							installationId: GITHUB_LABS,
							message: "unreachable",
							needsPermission: false,
						},
					})
					s.emitted(StepEvents.ChangedSaving({ isSaving: false }))
					s.expect(alert).toExist()
					s.expect(link("Open the GitHub App settings")).toBeAbsent()
					s.click(button("Add example-labs")).expectExact(AddGithubCostSource)
					s.emitted(StepEvents.ChangedSaving({ isSaving: true }))
					s.resolve(AddGithubCostSource, { _tag: "SucceededAdd", accountLogin: "example-labs" })
					s.emitted(
						StepEvents.ChangedSaving({ isSaving: false }),
						StepEvents.Added({
							title: "GitHub added",
							description: "The first sync of example-labs runs within a few minutes.",
						}),
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})
