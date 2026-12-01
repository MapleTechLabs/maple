import * as Policy from "@maple/domain/policy"
import { OrgId } from "@maple/domain"
import { RepoScanConflictError, RepoScanForbiddenError, RepoScanPersistenceError } from "@maple/domain/http"
import type { RepoScanFindingsResponse, RepoScanRepositoriesResponse } from "@maple/domain/http"
import { RepoScanId, type RepoScanFindingKind } from "@maple/domain/repo-scan"
import { Result, Schema, Array as Arr } from "effect"
import {
	click,
	Command,
	expect as expectView,
	expectOutMessage,
	given,
	role,
	scene,
	text,
	type,
	within,
	withViewInputs,
	Mount,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { toLoadFailure } from "@maple/views/data/load-failure"
import {
	cleanRepositoriesOf,
	FINDING_IDS,
	misconfigurationsOf,
	noFindings,
	noRepositories,
	noSandboxOf,
	partialScansOf,
	REPOSITORY_IDS,
	repositoriesOf,
	secretsOf,
	unscannedOf,
} from "../../../lab/security-repo-scan-fixture"
import { AppRoute, hrefOf } from "../../../route"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import * as Select from "@maple/views/ui/select"
import { type PageContext, PageOutMessage } from "../../contract"
import { UpdateRepoScanFinding } from "./command"
import { fileHrefOf } from "./derive"
import { Message, type Model } from "./model"
import { initFor, update } from "./update"
import { view as pageView } from "./view"

const ENGINEER = Policy.grantsOf(["org:engineer"])
const MEMBER = Policy.grantsOf(["org:member"])

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_acme"),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasSecurityPosture: true,
}
const NOW = Date.UTC(2026, 10, 1, 9, 0)
const PAYMENTS = REPOSITORY_IDS.payments
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)
const apply = (model: Model, messages: ReadonlyArray<(model: Model) => Message>): Model =>
	Arr.reduce(messages, model, (current, toMessage) => pageUpdate(current, toMessage(current)).model)

const loaded = (
	kind: RepoScanFindingKind = "secret",
	repositories: RepoScanRepositoriesResponse = repositoriesOf(NOW),
	findings: RepoScanFindingsResponse = kind === "secret" ? secretsOf(NOW) : misconfigurationsOf(NOW),
	canEdit = true,
): Model =>
	apply(initFor(kind, context).model, [
		() => Message.ReadClock({ nowMs: NOW }),
		() => Message.CompletedReadGrants({ grants: canEdit ? ENGINEER : MEMBER }),
		(model) =>
			Message.CompletedFetchRepositories({
				key: model.repositories.key ?? "",
				result: Result.succeed(repositories),
			}),
		(model) =>
			Message.CompletedFetchFindings({
				key: model.findings.key ?? "",
				result: Result.succeed(findings),
			}),
	])

const status = (value: string) => () =>
	Message.GotStatusSelectMessage({ message: Select.Message.SelectedItem({ index: 0, value }) })

const forbiddenFailure = toLoadFailure(new RepoScanForbiddenError({ message: "Missing security:manage" }))
const forbidden = Result.fail(forbiddenFailure)

const mounted = Mount.resolve(Dialog.MountDialog, Dialog.Message.CompletedMountDialog())

const opened = (model: Model, findingId = FINDING_IDS.awsKey): Model =>
	pageUpdate(model, Message.ClickedFinding({ findingId })).model

describe("security repository scan pages", () => {
	test("entering reads the repositories and the page's kind of findings", () => {
		expect(names(initFor("secret", context).commands)).toEqual(
			expect.arrayContaining(["SecurityApiRepoScanRepositories", "SecurityApiRepoScanFindings"]),
		)
	})

	test("outside the securityPosture rollout nothing is read and the page says so", () => {
		const off = initFor("secret", { ...context, hasSecurityPosture: false })
		expect(names(off.commands)).toEqual([])
		scene(
			{ update: pageUpdate, view },
			given(off.model),
			expectView(text("Secret scanning is not enabled for this organization")).toExist(),
		)
	})

	test("while loading, the rail shows and the content is busy", () => {
		scene(
			{ update: pageUpdate, view },
			given(initFor("secret", context).model),
			expectView(role("link", { name: /Infrastructure as code/ })).toExist(),
			expectView(role("table", { name: "Repositories" })).toBeAbsent(),
		)
	})

	test("a failed read shows the error with a retry that reads again", () => {
		const failed = apply(initFor("misconfiguration", context).model, [
			(model) =>
				Message.CompletedFetchRepositories({
					key: model.repositories.key ?? "",
					result: Result.fail(toLoadFailure(new RepoScanPersistenceError({ message: "down" }))),
				}),
		])
		scene(
			{ update: pageUpdate, view },
			given(failed),
			expectView(text("Couldn't load infrastructure scans")).toExist(),
			expectView(role("button", { name: "Try again" })).toExist(),
		)
		expect(names(pageUpdate(failed, Message.ClickedRetry()).commands)).toContain(
			"SecurityApiRepoScanRepositories",
		)
	})

	test("with no connected repository, the page is the GitHub on-ramp", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("secret", noRepositories, noFindings)),
			expectView(text("Connect a repository to scan it for secrets")).toExist(),
			expectView(role("link", { name: "Connect GitHub" })).toHaveAttr(
				"href",
				hrefOf(AppRoute.Integrations({ search: {} })),
			),
		)
	})

	test("secrets list open findings worst first with the commit that added them", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded()),
			expectView(role("table", { name: "Secrets" })).toExist(),
			expectView(text("AWS access key")).toExist(),
			expectView(text("Stripe secret key")).toExist(),
			expectView(
				within(role("table", { name: "Secrets" }), role("columnheader", { name: "Committed" })),
			).toExist(),
			// Dismissed findings wait behind the status filter.
			expectView(text("Private key")).toBeAbsent(),
		)
	})

	test("the repositories table says how each repository was last scanned", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded()),
			expectView(within(role("table", { name: "Repositories" }), text("full history"))).toExist(),
			expectView(within(role("table", { name: "Repositories" }), text("2 secrets"))).toExist(),
			expectView(within(role("table", { name: "Repositories" }), text("No open secrets"))).toExist(),
		)
	})

	test("a never scanned repository and a failed scan are not called clean", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("secret", unscannedOf(NOW), noFindings)),
			expectView(text("Not scanned yet")).toExist(),
			expectView(text("Scan failed")).toExist(),
			expectView(text("The sandbox could not clone the repository.")).toExist(),
			expectView(text("No secrets found")).toBeAbsent(),
		)
	})

	test("every repository scanned with nothing open shows the calm clean state", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("misconfiguration", cleanRepositoriesOf(NOW), noFindings)),
			expectView(text("No misconfigurations found")).toExist(),
		)
	})

	test("misconfigurations name the check, the resource and the file type", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("misconfiguration")),
			expectView(role("table", { name: "Misconfigurations" })).toExist(),
			expectView(text("AWS-0086 · terraform")).toExist(),
			expectView(text("aws_s3_bucket.assets")).toExist(),
			expectView(role("columnheader", { name: "Committed" })).toBeAbsent(),
			expectView(text("Privileged container")).toBeAbsent(),
		)
	})

	test("the status filter shows fixed findings, and All shows every one", () => {
		scene(
			{ update: pageUpdate, view },
			given(apply(loaded("misconfiguration"), [status("fixed")])),
			expectView(text("Privileged container")).toExist(),
			expectView(text("S3 Access block should block public ACL")).toBeAbsent(),
		)
		scene(
			{ update: pageUpdate, view },
			given(apply(loaded(), [status("all")])),
			expectView(text("Private key")).toExist(),
			expectView(text("AWS access key")).toExist(),
		)
	})

	test("the repository filter keeps one repository's findings and drops the repository name", () => {
		const onlyPayments = apply(loaded("misconfiguration"), [
			() =>
				Message.GotRepositorySelectMessage({
					message: Select.Message.SelectedItem({ index: 1, value: PAYMENTS }),
				}),
		])
		scene(
			{ update: pageUpdate, view },
			given(onlyPayments),
			expectView(text("Image user should not be 'root'")).toExist(),
			expectView(text("S3 Access block should block public ACL")).toBeAbsent(),
		)
	})

	test("Scan now requests a scan, shows it queued, and polls until a newer scan finishes", () => {
		const clicked = pageUpdate(loaded(), Message.ClickedScanNow({ repositoryId: PAYMENTS }))
		expect(names(clicked.commands)).toEqual(["SecurityApiRequestRepoScan"])
		expect(
			names(pageUpdate(clicked.model, Message.ClickedScanNow({ repositoryId: PAYMENTS })).commands),
		).toEqual([])
		const queued = pageUpdate(
			clicked.model,
			Message.CompletedScanRequest({
				repositoryId: PAYMENTS,
				result: Result.succeed({ queued: true }),
			}),
		)
		expect(queued.outMessage).toMatchObject({ title: "Scan queued" })
		scene(
			{ update: pageUpdate, view },
			given(queued.model),
			expectView(role("button", { name: "Scan queued" })).toHaveAttr("disabled", "true"),
		)
		const ticked = pageUpdate(queued.model, Message.TickedScanPoll({ nowMs: NOW + 5_000 }))
		expect(names(ticked.commands)).toEqual(["SecurityApiRepoScanRepositories"])
		const rescanned: RepoScanRepositoriesResponse = {
			scanAvailable: true,
			repositories: Arr.map(repositoriesOf(NOW).repositories, (repository) =>
				repository.id === PAYMENTS && repository.latestScan !== null
					? {
							...repository,
							latestScan: {
								...repository.latestScan,
								id: Schema.decodeSync(RepoScanId)("9e8d7c6b-5a49-4382-a716-152433221100"),
							},
						}
					: repository,
			),
		}
		const finished = pageUpdate(
			ticked.model,
			Message.CompletedFetchRepositories({
				key: ticked.model.repositories.key ?? "",
				result: Result.succeed(rescanned),
			}),
		)
		expect(finished.model.pendingScans).toEqual([])
		expect(names(finished.commands)).toEqual(["SecurityApiRepoScanFindings"])
	})

	test("a pending scan stops polling after five minutes", () => {
		const queued = apply(loaded(), [
			() => Message.ClickedScanNow({ repositoryId: PAYMENTS }),
			() =>
				Message.CompletedScanRequest({
					repositoryId: PAYMENTS,
					result: Result.succeed({ queued: true }),
				}),
		])
		const late = pageUpdate(queued, Message.TickedScanPoll({ nowMs: NOW + 301_000 }))
		expect(late.model.pendingScans).toEqual([])
		expect(names(late.commands)).toEqual([])
	})

	test("a refused Scan now says why and leaves nothing pending", () => {
		const refused = apply(loaded(), [() => Message.ClickedScanNow({ repositoryId: PAYMENTS })])
		const answered = pageUpdate(
			refused,
			Message.CompletedScanRequest({
				repositoryId: PAYMENTS,
				result: Result.fail(
					toLoadFailure(
						new RepoScanConflictError({
							message:
								"This repository was scanned moments ago. Try again in a couple of minutes.",
							reason: "cooldown",
						}),
					),
				),
			}),
		)
		expect(answered.outMessage).toMatchObject({
			type: "error",
			title: "Scan not started",
			description: "This repository was scanned moments ago. Try again in a couple of minutes.",
		})
		expect([answered.model.pendingScans, answered.model.requestingScans]).toEqual([[], []])
	})

	test("without a repository sandbox there is no Scan now, and the page says results are not updated", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("secret", noSandboxOf(NOW))),
			expectView(role("button", { name: "Scan now" })).toBeAbsent(),
			expectView(
				text("Repository scans do not run on this deployment, so these results are not updated."),
			).toExist(),
		)
	})

	test("secret scans that left history unread say so", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("secret", partialScansOf(NOW))),
			expectView(
				within(role("table", { name: "Repositories" }), text("history too large to scan fully")),
			).toExist(),
			expectView(
				within(role("table", { name: "Repositories" }), text("more secrets than a scan keeps")),
			).toExist(),
			expectView(within(role("table", { name: "Repositories" }), text("secret scan paused"))).toExist(),
		)
	})

	test("the footnote says only the tracked branch is scanned", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("misconfiguration")),
			expectView(text(/other branches and pull requests are not scanned/)).toExist(),
		)
	})

	test("a member sees Scan now locked", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded("secret", repositoriesOf(NOW), secretsOf(NOW), false)),
			expectView(
				within(role("table", { name: "Repositories" }), role("button", { name: "Scan now" })),
			).toBeDisabled(),
		)
	})

	test("a secret's sheet says to rotate it and links the file at the commit that added it", () => {
		const finding = Arr.getUnsafe(secretsOf(NOW).findings, 0)
		scene(
			{ update: pageUpdate, view },
			given(opened(loaded())),
			mounted,
			expectView(role("dialog")).toExist(),
			expectView(text(/Revoke and rotate the credential/)).toExist(),
			expectView(role("link", { name: "config/deploy.env:3" })).toHaveAttr(
				"href",
				fileHrefOf(finding) ?? "",
			),
			expectView(role("button", { name: "Accept risk" })).toExist(),
		)
		expect(fileHrefOf(finding)).toBe(
			`https://github.com/acme/payments-api/blob/${finding.commitSha}/config/deploy.env#L3`,
		)
	})

	test("a misconfiguration's sheet shows the resolution and links the check", () => {
		scene(
			{ update: pageUpdate, view },
			given(opened(loaded("misconfiguration"), FINDING_IDS.publicBucket)),
			mounted,
			expectView(text("Enable blocking any PUT calls with a public ACL specified.")).toExist(),
			expectView(role("link", { name: "AWS-0086" })).toHaveAttr(
				"href",
				"https://avd.aquasec.com/misconfig/aws-0086",
			),
			expectView(text("aws_s3_bucket.assets")).toExist(),
		)
	})

	test("Dismiss needs a reason, then writes the status with it", () => {
		scene(
			{ update: pageUpdate, view },
			given(opened(loaded())),
			mounted,
			click(role("button", { name: "Dismiss" })),
			Command.expectNone(),
			expectView(text("Add a reason. It is shown on the finding with your name.")).toExist(),
			type(role("textbox", { name: "Reason" }), "Revoked on 11-20"),
			click(role("button", { name: "Dismiss" })),
			Command.expectHas(
				UpdateRepoScanFinding({
					findingId: FINDING_IDS.awsKey,
					status: "dismissed",
					reason: "Revoked on 11-20",
				}),
			),
			Command.resolve(UpdateRepoScanFinding, Message.CompletedTriage({ result: forbidden })),
			expectOutMessage(
				PageOutMessage.RequestedToast({
					type: "error",
					title: forbiddenFailure.title,
					description: forbiddenFailure.message,
				}),
			),
		)
	})

	test("a dismissed finding shows its reason and is reopened without one", () => {
		const dismissed = apply(loaded(), [
			status("dismissed"),
			() => Message.ClickedFinding({ findingId: FINDING_IDS.privateKey }),
		])
		scene(
			{ update: pageUpdate, view },
			given(dismissed),
			mounted,
			expectView(text("Throwaway key for the TLS test fixtures, never used outside CI.")).toExist(),
			click(role("button", { name: "Reopen" })),
			Command.expectHas(
				UpdateRepoScanFinding({ findingId: FINDING_IDS.privateKey, status: "open", reason: "" }),
			),
			Command.resolve(UpdateRepoScanFinding, Message.CompletedTriage({ result: forbidden })),
		)
	})

	test("a member sees the finding with its triage actions locked", () => {
		scene(
			{ update: pageUpdate, view },
			given(opened(loaded("secret", repositoriesOf(NOW), secretsOf(NOW), false))),
			mounted,
			expectView(role("button", { name: "Dismiss" })).toBeDisabled(),
			expectView(role("button", { name: "Accept risk" })).toBeDisabled(),
			expectView(role("textbox", { name: "Reason" })).toBeAbsent(),
		)
	})

	test("a saved triage reads the findings again and says what changed", () => {
		const finding = Arr.getUnsafe(secretsOf(NOW).findings, 0)
		const saving = apply(opened(loaded()), [
			() =>
				Message.GotReasonMessage({ message: Field.Message.ChangedValue({ value: "Test account" }) }),
			() => Message.ClickedTriage({ status: "accepted_risk" }),
		])
		const saved = pageUpdate(
			saving,
			Message.CompletedTriage({ result: Result.succeed({ ...finding, status: "accepted_risk" }) }),
		)
		expect(names(saved.commands)).toEqual(["SecurityApiRepoScanFindings"])
		expect(saved.outMessage).toMatchObject({ title: "Marked accepted risk" })
		expect(saved.model.reason.value).toBe("")
	})
})
