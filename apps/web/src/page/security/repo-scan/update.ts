import * as Policy from "@maple/domain/policy"
import type {
	RepoScanFindingKind,
	RepoScanFindingStatus,
	RepoScanFindingTriageStatus,
} from "@maple/domain/repo-scan"
import { Option, Result, Array as Arr, String as Str } from "effect"
import { Command } from "foldkit"
import * as Keyed from "@maple/views/data/keyed"
import { requestKey } from "@maple/views/data/request-key"
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import * as Dialog from "@maple/views/ui/dialog"
import * as Field from "@maple/views/ui/field"
import * as Select from "@maple/views/ui/select"
import { type PageContext, PageOutMessage, type PageReturn } from "../../contract"
import { chainAll, slotStep } from "../../kit/keyed-step"
import {
	FetchRepoScanFindings,
	FetchRepoScanRepositories,
	ReadRepoScanClock,
	ReadRepoScanGrants,
	RequestRepoScan,
	UpdateRepoScanFinding,
} from "./command"
import {
	ALL_REPOSITORIES,
	isScanPending,
	PAGE_ROWS,
	reasonErrorOf,
	repositoriesOf,
	selectedFindingOf,
	settlePendingScans,
	STATUS_FILTER_LABEL,
	unexpiredScans,
} from "./derive"
import { canManage, Message, type Model } from "./model"

type Return = PageReturn<Model, Message>

const toast = (type: "success" | "error", title: string, description = "") =>
	PageOutMessage.RequestedToast({ type, title, description })

const readRepositories = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return =>
	slotStep(
		model,
		model.repositories,
		(repositories) => ({ repositories }),
		requestKey(context.orgId, "repoScan.listRepositories", {}),
		mode,
		(key) => FetchRepoScanRepositories({ key }),
	)

const readFindings = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return =>
	slotStep(
		model,
		model.findings,
		(findings) => ({ findings }),
		requestKey(context.orgId, "repoScan.listFindings", { kind: model.kind }),
		mode,
		(key) => FetchRepoScanFindings({ key, kind: model.kind }),
	)

const readAll = (model: Model, context: PageContext, mode: Keyed.ReadMode): Return =>
	chainAll(model, [
		(next) => readRepositories(next, context, mode),
		(next) => readFindings(next, context, mode),
	])

export const initialModel = (kind: RepoScanFindingKind, isEnabled: boolean): Model => ({
	kind,
	isEnabled,
	nowMs: 0,
	grants: isClerkAuthEnabled ? [] : Policy.allPermissions,
	repositories: Keyed.idle(),
	findings: Keyed.idle(),
	statusSelect: Select.init(`security-${kind}-status`, { value: "open", selectedIndex: 0 }),
	repositorySelect: Select.init(`security-${kind}-repository`, {
		value: ALL_REPOSITORIES,
		selectedIndex: 0,
	}),
	shownRows: PAGE_ROWS,
	requestingScans: [],
	pendingScans: [],
	selectedId: null,
	sheet: Dialog.init(`security-${kind}-finding`, "sheet"),
	reason: Field.init(),
	isReasonSubmitted: false,
	savingStatus: null,
})

/** Outside the `securityPosture` rollout the tab reads nothing: the endpoints would refuse it. */
export const initFor = (kind: RepoScanFindingKind, context: PageContext): Return => {
	const model = initialModel(kind, context.hasSecurityPosture === true)
	if (!model.isEnabled) return { model }
	const loaded = readAll(model, context, "Load")
	return {
		...loaded,
		commands: [
			ReadRepoScanClock(),
			...(isClerkAuthEnabled ? [ReadRepoScanGrants()] : []),
			...(loaded.commands ?? []),
		],
	}
}

const selectStep = (
	model: Model,
	select: Select.Model,
	message: Select.Message,
	write: (select: Select.Model) => Partial<Model>,
	wrap: (message: Select.Message) => Message,
): Return => {
	const next = Select.update(select, message)
	return {
		model: { ...model, ...write(next.model) },
		commands: Command.mapMessages(next.commands ?? [], wrap),
	}
}

const sheetStep = (model: Model, result: ReturnType<typeof Dialog.update>): Return => ({
	model: { ...model, sheet: result.model },
	commands: Command.mapMessages(result.commands ?? [], (message) => Message.GotSheetMessage({ message })),
})

/** A finished scan changes the findings, so they are read again. */
const afterRepositories = (model: Model, context: PageContext): Return => {
	if (model.pendingScans.length === 0) return { model }
	const { pending, hasSettled } = settlePendingScans(model.pendingScans, repositoriesOf(model))
	const settled = { ...model, pendingScans: pending }
	return hasSettled ? readFindings(settled, context, "Supersede") : { model: settled }
}

const TRIAGE_TOAST = {
	open: "Finding reopened",
	dismissed: `Marked ${Str.toLowerCase(STATUS_FILTER_LABEL.dismissed)}`,
	accepted_risk: `Marked ${Str.toLowerCase(STATUS_FILTER_LABEL.accepted_risk)}`,
} satisfies Record<RepoScanFindingTriageStatus, string>

const triageStatusOf = (status: RepoScanFindingStatus): RepoScanFindingTriageStatus =>
	status === "fixed" ? "open" : status

const triage = (model: Model, status: RepoScanFindingTriageStatus): Return => {
	const finding = selectedFindingOf(model)
	if (finding === null || !canManage(model) || model.savingStatus !== null) return { model }
	const reason = Str.trim(model.reason.value)
	// Reopening needs no reason; setting a finding aside does.
	if (status !== "open" && reasonErrorOf(reason) !== null)
		return { model: { ...model, isReasonSubmitted: true } }
	return {
		model: { ...model, isReasonSubmitted: true, savingStatus: status },
		commands: [UpdateRepoScanFinding({ findingId: finding.id, status, reason })],
	}
}

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		ReadClock: ({ nowMs }) => ({ model: { ...model, nowMs } }),
		CompletedReadGrants: ({ grants }) => ({ model: { ...model, grants } }),
		CompletedFetchRepositories: ({ key, result }) =>
			afterRepositories(
				{ ...model, repositories: Keyed.accept(model.repositories, key, result) },
				context,
			),
		CompletedFetchFindings: ({ key, result }) => ({
			model: { ...model, findings: Keyed.accept(model.findings, key, result) },
		}),
		ClickedRetry: () => readAll(model, context, "Refresh"),
		ClickedScanNow: ({ repositoryId }) =>
			isScanPending(model, repositoryId) || !canManage(model)
				? { model }
				: {
						model: { ...model, requestingScans: [...model.requestingScans, repositoryId] },
						commands: [RequestRepoScan({ repositoryId })],
					},
		CompletedScanRequest: ({ repositoryId, result }) => {
			const requested = {
				...model,
				requestingScans: Arr.filter(model.requestingScans, (id) => id !== repositoryId),
			}
			return Result.match(result, {
				onSuccess: () => {
					const repository = Option.getOrUndefined(
						Arr.findFirst(repositoriesOf(model), (entry) => entry.id === repositoryId),
					)
					const pending = {
						repositoryId,
						requestedAtMs: model.nowMs,
						previousScanId: repository?.latestScan?.id ?? null,
					}
					return {
						model: { ...requested, pendingScans: [...requested.pendingScans, pending] },
						outMessage: toast("success", "Scan queued", repository?.fullName ?? ""),
					}
				},
				onFailure: (failure) => ({
					model: requested,
					outMessage: toast("error", failure.title, failure.message),
				}),
			})
		},
		TickedScanPoll: ({ nowMs }) => {
			const pendingScans = unexpiredScans(model.pendingScans, nowMs)
			const next = { ...model, nowMs, pendingScans }
			return pendingScans.length === 0 ? { model: next } : readRepositories(next, context, "Supersede")
		},
		GotStatusSelectMessage: ({ message: inner }) =>
			selectStep(
				model,
				model.statusSelect,
				inner,
				(statusSelect) => ({ statusSelect, shownRows: PAGE_ROWS }),
				(next) => Message.GotStatusSelectMessage({ message: next }),
			),
		GotRepositorySelectMessage: ({ message: inner }) =>
			selectStep(
				model,
				model.repositorySelect,
				inner,
				(repositorySelect) => ({ repositorySelect, shownRows: PAGE_ROWS }),
				(next) => Message.GotRepositorySelectMessage({ message: next }),
			),
		ClickedShowMoreRows: () => ({ model: { ...model, shownRows: model.shownRows + PAGE_ROWS } }),
		ClickedFinding: ({ findingId }) =>
			sheetStep(
				{ ...model, selectedId: findingId, reason: Field.init(), isReasonSubmitted: false },
				Dialog.open(model.sheet),
			),
		ClickedExternalLink: () => ({ model }),
		GotSheetMessage: ({ message: inner }) => sheetStep(model, Dialog.update(model.sheet, inner)),
		GotReasonMessage: ({ message: inner }) => ({
			model: { ...model, reason: Field.update(model.reason, inner).model },
		}),
		ClickedTriage: ({ status }) => triage(model, status),
		CompletedTriage: ({ result }) =>
			Result.match(result, {
				onSuccess: (finding) => ({
					...readFindings(
						{ ...model, savingStatus: null, isReasonSubmitted: false, reason: Field.init() },
						context,
						"Supersede",
					),
					outMessage: toast("success", TRIAGE_TOAST[triageStatusOf(finding.status)], finding.title),
				}),
				onFailure: (failure) => ({
					model: { ...model, savingStatus: null },
					outMessage: toast("error", failure.title, failure.message),
				}),
			}),
	})
