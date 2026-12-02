// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Spend & models and Add target tests, on the Effect UI dialogs: what each form sends,
// what it refuses before sending, and where a server refusal is reported.
import {
	ApiRequestValidationError,
	SecurityAuditRepositoryNotConnectedError,
	SecurityAuditTargetExistsError,
} from "@maple/domain/http"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Array as Arr, Effect, Option, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import { githubStatusOf, runsOf, settingsOf, targetsOf } from "../../../../lab/security-fixture"
import { toCreateFailure } from "../../../../page/security/kit/api"
import { SECURITY_NOW_MS } from "../fixtures"
import { AddTargetDialog, makeAddTargetDialog } from "./AddTargetDialog"
import {
	AddTargetEvents,
	AddTargetMessage as A,
	type AddTargetModel,
	CreateSecurityTarget,
	defaultBranch,
	StartFirstRun,
} from "./add-target-form"
import {
	makeSpendSettingsDialog,
	SaveSecuritySettings,
	SpendSettingsDialog,
	SpendSettingsEvents,
	SpendSettingsMessage as S,
} from "./SpendSettingsDialog"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }
const argsOf = (s: Pending) => s.pending[0]?.command.args

const form = Locator.inside(HtmlLocator.role("dialog"), Locator.tag("form"))
const limitField = HtmlLocator.label("Monthly spend limit")

const SETTINGS = settingsOf(SECURITY_NOW_MS)
const REPOSITORIES = Arr.filter(githubStatusOf().repositories, (repo) => repo.status === "active")
const REPOSITORY = Option.getOrThrow(Arr.head(REPOSITORIES))
const TARGET = Option.getOrThrow(Arr.head(targetsOf(SECURITY_NOW_MS).targets))
const RUN = Option.getOrThrow(Arr.head(runsOf(SECURITY_NOW_MS).runs))
/** A verifier that is not the org's hunter, and a hunter that is not its verifier. */
const OTHER_HUNTER = "openai/gpt-6-luna"

describe("spend and models", () => {
	it("the form opens on the org's limit and models, and saving sends exactly what it shows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SpendSettingsDialog, { settings: SETTINGS, open: true })
					assert.strictEqual(s.model.limit.value, String(SETTINGS.monthlySpendLimitUsd))
					assert.strictEqual(s.model.discovery, SETTINGS.discoveryModel)
					assert.strictEqual(s.model.validation, SETTINGS.validationModel)
					s.send(S.ChangedLimit({ value: "3,500" }))
					s.send(S.Submitted()).expectExact(SaveSecuritySettings)
					assert.deepStrictEqual(argsOf(s), {
						payload: {
							monthlySpendLimitUsd: 3500,
							discoveryModel: SETTINGS.discoveryModel,
							validationModel: SETTINGS.validationModel,
						},
					})
					// Escape while it saves keeps the dialog: the answer has a form to land in.
					s.keepPending(SaveSecuritySettings).send(S.ClosedDialog())
					s.resolve(SaveSecuritySettings, { ...SETTINGS, monthlySpendLimitUsd: 3500 }).emitted(
						SpendSettingsEvents.Saved({ settings: { ...SETTINGS, monthlySpendLimitUsd: 3500 } }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a comma read as a decimal separator is refused, a thousands separator is not", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SpendSettingsDialog, { settings: SETTINGS, open: true })
					s.type(limitField, "12,50").submit(form).expectNone()
					s.expect(Locator.text("Enter whole dollars from 1 to", { exact: false })).toExist()
					s.type(limitField, "1,000").submit(form).expectExact(SaveSecuritySettings)
					s.resolve(SaveSecuritySettings, SETTINGS).emitted(
						SpendSettingsEvents.Saved({ settings: SETTINGS }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("verifying on the hunting model is refused before anything is sent", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(SpendSettingsDialog, { settings: SETTINGS, open: true })
					s.send(S.PickedValidation({ value: SETTINGS.discoveryModel }))
					s.send(S.Submitted()).expectNone()
					assert.isTrue(s.model.isSubmitted)
					const shown = yield* HtmlScene.make(
						makeSpendSettingsDialog({ validation: SETTINGS.discoveryModel, isSubmitted: true }),
						{
							settings: SETTINGS,
							open: true,
						},
					)
					shown
						.expect(Locator.text("Pick a different model than the one hunting", { exact: false }))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a refused save stays open and says why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const failure = toLoadFailure(new Error("The settings could not be saved"))
					const s = yield* HtmlScene.make(SpendSettingsDialog, { settings: SETTINGS, open: true })
					s.submit(form).expectExact(SaveSecuritySettings).fail(SaveSecuritySettings, failure)
					s.expect(Locator.inside(HtmlLocator.role("alert"), Locator.text(failure.title))).toExist()
					s.expect(HtmlLocator.role("dialog")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

const openAddTarget = (orgSettings = SETTINGS) =>
	Story.make(AddTargetDialog, { open: true, repositories: REPOSITORIES, orgSettings })

const ADD_PROPS = { open: true, repositories: REPOSITORIES, orgSettings: SETTINGS }

/** The dialog with a repository picked and its default branch filled in. */
const picked = (seed: Partial<AddTargetModel> = {}) =>
	makeAddTargetDialog({
		repository: REPOSITORY.fullName,
		branch: Field.init(defaultBranch(REPOSITORY)),
		...seed,
	})

describe("add target", () => {
	it("an empty form says what is missing and sends nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AddTargetDialog, ADD_PROPS)
					s.submit(form).expectNone()
					s.expect(Locator.text("Pick a repository.")).toExist()
					s.expect(Locator.text("Enter a branch name git would accept.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the picked branch and only the models that differ from the org's are what the create sends", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* openAddTarget()
					s.send(A.PickedRepository({ value: REPOSITORY.fullName }))
					assert.strictEqual(s.model.branch.value, defaultBranch(REPOSITORY))
					s.send(A.ChangedBranch({ value: "release" }))
					s.send(A.PickedProfile({ value: "quick" }))
					s.send(A.PickedDiscovery({ value: OTHER_HUNTER }))
					s.send(A.Submitted()).expectExact(CreateSecurityTarget)
					assert.deepStrictEqual(argsOf(s), {
						payload: {
							repository: REPOSITORY.fullName,
							branch: "release",
							profile: "quick",
							discoveryModel: OTHER_HUNTER,
						},
					})
					s.resolve(CreateSecurityTarget, TARGET).expectExact(StartFirstRun)
					s.resolve(StartFirstRun, RUN).emitted(AddTargetEvents.Added({ target: TARGET, run: RUN }))
				}),
			),
		).resolves.toBeUndefined())

	it("verifying on the hunting model is reported under the models and sends nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						picked({ validation: SETTINGS.discoveryModel }),
						ADD_PROPS,
					)
					s.submit(form).expectNone()
					s.expect(
						Locator.text("Pick a different model to verify than to hunt", { exact: false }),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a created target starts its first run, and the page hears both", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* openAddTarget()
					s.send(A.PickedRepository({ value: REPOSITORY.fullName }))
					s.send(A.Submitted()).expectExact(CreateSecurityTarget)
					// The dialog stays open while the create is out.
					s.keepPending(CreateSecurityTarget).send(A.ClosedDialog())
					assert.isTrue(s.model.isPending)
					s.resolve(CreateSecurityTarget, TARGET).expectExact(StartFirstRun)
					assert.deepStrictEqual(argsOf(s), { targetId: TARGET.id })
					s.resolve(StartFirstRun, RUN).emitted(AddTargetEvents.Added({ target: TARGET, run: RUN }))
				}),
			),
		).resolves.toBeUndefined())

	it("a first run that does not start still reports the target as added", () =>
		expect(
			run(
				Effect.gen(function* () {
					const failure = toLoadFailure(new Error("Credits used up"))
					const s = yield* openAddTarget()
					s.send(A.PickedRepository({ value: REPOSITORY.fullName }))
					s.send(A.Submitted()).expectExact(CreateSecurityTarget)
					s.resolve(CreateSecurityTarget, TARGET).expectExact(StartFirstRun)
					s.fail(StartFirstRun, failure).emitted(
						AddTargetEvents.AddedWithoutRun({ target: TARGET, failure }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("without Start now the created target is added with no run", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* openAddTarget()
					s.send(A.PickedRepository({ value: REPOSITORY.fullName }))
					s.send(A.ToggledStartNow())
					s.send(A.Submitted()).expectExact(CreateSecurityTarget)
					s.resolve(CreateSecurityTarget, TARGET).emitted(
						AddTargetEvents.Added({ target: TARGET, run: null }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it.each([
		[
			"a target that exists is reported under the branch",
			toLoadFailure(new SecurityAuditTargetExistsError({ message: "exists" })),
			"This branch is already a target. Open it from the targets table.",
		],
		[
			"a repository the GitHub App cannot read is reported under the repository",
			toLoadFailure(
				new SecurityAuditRepositoryNotConnectedError({
					message: "not connected",
					repository: "acme/x",
				}),
			),
			"Maple's GitHub App cannot read this repository. Grant it access in GitHub, then try again.",
		],
		[
			"a scope path the server refuses is reported under the scope field in the server's words",
			toCreateFailure(
				new ApiRequestValidationError({
					message: "Invalid request",
					param: "scopePaths[0]",
					details: ["scopePaths[0]: Expected a path inside the repository"],
				}),
			),
			"Expected a path inside the repository",
		],
	])("%s", (_name, failure, message) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(picked(), ADD_PROPS)
					s.submit(form).expectExact(CreateSecurityTarget).fail(CreateSecurityTarget, failure)
					s.expect(Locator.text(message)).toExist()
					// Reported beside its field, not again above the form.
					s.expect(Locator.text(failure.title)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined(),
	)

	it("an unsafe or overlong scope path is refused", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* openAddTarget()
					s.send(A.PickedRepository({ value: REPOSITORY.fullName }))
					s.send(A.ChangedScope({ value: "../secrets" }))
					s.send(A.AddedScopePath())
					assert.deepStrictEqual(s.model.scopePaths, [])
					s.send(A.Submitted()).expectNone()
					s.send(A.ChangedScope({ value: Str.repeat(513)("a") }))
					s.send(A.Submitted()).expectNone()
					const shown = yield* HtmlScene.make(
						picked({
							scopeDraft: Field.changedValue(Field.init(), "../secrets"),
							isSubmitted: true,
						}),
						ADD_PROPS,
					)
					shown.expect(Locator.text("without .. or a leading slash", { exact: false })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the draft path counts toward the 100-path cap", () =>
		expect(
			run(
				Effect.gen(function* () {
					const paths = Arr.makeBy(100, (index) => `services/s${index}`)
					const s = yield* Story.make(picked({ scopePaths: paths }), ADD_PROPS)
					s.send(A.ChangedScope({ value: "services/one-more" }))
					s.send(A.AddedScopePath())
					assert.strictEqual(s.model.scopePaths.length, 100)
					s.send(A.Submitted()).expectNone()
					assert.isTrue(s.model.isSubmitted)
				}),
			),
		).resolves.toBeUndefined())

	it("with no readable repository the form points at GitHub", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AddTargetDialog, { ...ADD_PROPS, repositories: [] })
					s.expect(Locator.text("Connect GitHub first")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Open integrations" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
