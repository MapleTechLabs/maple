/** The Dependencies page's update: scans, filters, the scope, the matrix and the finding's triage. */
import type { DependencyFindingStatus, DependencyFindingTriageStatus } from "@maple/domain/dependency-scan"
import { Command } from "effect/ui"
import * as Field from "@maple/views/kit/Field"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { CloseRailSheet, Navigate, toast } from "../../../app-requests"
import {
	PollDependencyRepositories,
	RefreshDependencyFindings,
	RetryDependencies,
	ScanRepository,
	TriageDependencyFinding,
} from "../../../queries/security-dependencies"
import { hasStopped, runningKeyOf } from "../kit/running-scans"
import type { DependenciesDef } from "./DependenciesPage"
import {
	ALL_REPOSITORIES,
	dependenciesHref,
	isScanPending,
	PAGE_ROWS,
	reasonErrorOf,
	selectedFindingOf,
	settlePendingScans,
	STATUS_FILTER_LABEL,
	statusFilterFrom,
	unexpiredScans,
} from "./derive"
import { DependenciesMessage as Msg } from "./messages"
import { canManage } from "./model"
import { viewStateOf } from "./state"

type Impl = Parameters<typeof DependenciesDef.make>[0]

const TRIAGE_TOAST = {
	open: "Finding reopened",
	dismissed: `Marked ${Str.toLowerCase(STATUS_FILTER_LABEL.dismissed)}`,
	accepted_risk: `Marked ${Str.toLowerCase(STATUS_FILTER_LABEL.accepted_risk)}`,
} satisfies Record<DependencyFindingTriageStatus, string>

/** The answer's status as a triage one; a write never answers `fixed`, so it reads as open. */
const triageStatusOf = (status: DependencyFindingStatus): DependencyFindingTriageStatus =>
	status === "fixed" ? "open" : status

export const dependenciesUpdate: Impl["update"] = {
	ClickedRetry: ($) => $.run(RetryDependencies.make({})),
	ClickedScanNow: ($, { repositoryId }) =>
		isScanPending($.model, repositoryId)
			? $.model
			: $.evolve({ requestingScans: [...$.model.requestingScans, repositoryId] }).run(
					ScanRepository.make({ repositoryId }).pipe(
						Command.match({
							onSuccess: () => Msg.SucceededScanRequest({ repositoryId }),
							onFailure: (failure) => Msg.FailedScanRequest({ repositoryId, failure }),
						}),
					),
				),
	SucceededScanRequest: ($, { repositoryId }) => {
		const state = viewStateOf($.model, $.props, $.queries)
		const repository = Option.getOrUndefined(
			Arr.findFirst(state.repositories, (entry) => entry.id === repositoryId),
		)
		const pending = {
			repositoryId,
			requestedAtMs: state.nowMs,
			previousScanId: repository?.latestScan?.id ?? null,
		}
		return $.evolve({
			requestingScans: Arr.filter($.model.requestingScans, (id) => id !== repositoryId),
			pendingScans: [...$.model.pendingScans, pending],
		}).run(toast("success", "Scan queued", repository?.fullName ?? ""))
	},
	FailedScanRequest: ($, { repositoryId, failure }) =>
		$.evolve({
			requestingScans: Arr.filter($.model.requestingScans, (id) => id !== repositoryId),
		}).run(toast("error", failure.title, failure.message)),
	TickedScanPoll: ($, { nowMs }) => {
		const pendingScans = unexpiredScans($.model.pendingScans, nowMs)
		const { repositories } = viewStateOf($.model, $.props, $.queries)
		const isScanning = pendingScans.length > 0 || runningKeyOf(repositories, nowMs) !== ""
		// Only queued scans can run out: one still being requested has not started its two minutes.
		const lapsed = Arr.difference($.model.pendingScans, pendingScans)
		return $.evolve({ pendingScans }).run(
			...(isScanning ? [PollDependencyRepositories.make({})] : []),
			// A repository GitHub hides, or an empty one, ends its scan with nothing to show.
			...Arr.map(lapsed, ({ repositoryId }) => {
				// The list can be unreadable when the time runs out: the scan is still late.
				const name = Option.match(
					Arr.findFirst(repositories, ({ id }) => id === repositoryId),
					{ onNone: () => "The repository", onSome: ({ fullName }) => fullName },
				)
				return toast(
					"error",
					"No scan result yet",
					`${name} may still be queued. If nothing shows up, check that Maple can read it on GitHub.`,
				)
			}),
		)
	},
	// A finished scan changes the findings, so they are read again.
	SettledScans: ($) => {
		const { pending, hasSettled } = settlePendingScans(
			$.model.pendingScans,
			viewStateOf($.model, $.props, $.queries).repositories,
		)
		return hasSettled
			? $.evolve({ pendingScans: pending }).run(RefreshDependencyFindings.make({}))
			: $.model
	},
	SawRunningScans: ($) => {
		const state = viewStateOf($.model, $.props, $.queries)
		const runningScans = runningKeyOf(state.repositories, state.nowMs)
		const next = $.evolve({ runningScans })
		return hasStopped($.model.runningScans, runningScans)
			? next.run(RefreshDependencyFindings.make({}))
			: next
	},
	FoundUnknownRepository: ($) =>
		$.run(
			Navigate.make({
				url: dependenciesHref(null, viewStateOf($.model, $.props, $.queries).pane),
				isReplace: true,
			}),
		),
	// Another status is another list, read from its top.
	PickedStatus: ($, { value }) => $.evolve({ statusFilter: statusFilterFrom(value), shownRows: PAGE_ROWS }),
	// A repository picked in the switcher is the same link as its matrix column; the current one stays put.
	PickedScope: ($, { label }) => {
		const state = viewStateOf($.model, $.props, $.queries)
		const repositoryId =
			label === ALL_REPOSITORIES
				? null
				: Option.getOrNull(
						Option.map(
							Arr.findFirst(state.repositories, (repository) => repository.fullName === label),
							(repository) => repository.id,
						),
					)
		if (label !== ALL_REPOSITORIES && repositoryId === null) return $.model
		if ((repositoryId ?? "all") === state.scope) return $.model
		return $.evolve({ shownRows: PAGE_ROWS }).run(
			Navigate.make({
				// One repository has no repositories table, so it opens on its upgrade plan.
				url: dependenciesHref(repositoryId, state.pane === "repositories" ? "summary" : state.pane),
				isReplace: false,
			}),
		)
	},
	ClickedPackage: ($, { key }) =>
		$.evolve({
			expandedPackages: $.model.expandedPackages.includes(key)
				? Arr.filter($.model.expandedPackages, (expanded) => expanded !== key)
				: [...$.model.expandedPackages, key],
		}),
	ClickedShowAllRepositories: ($, { key }) => $.evolve({ fullPackages: [...$.model.fullPackages, key] }),
	ClickedShowMoreRows: ($) => $.evolve({ shownRows: Num.sum($.model.shownRows, PAGE_ROWS) }),
	ClickedFinding: ($, { findingId }) =>
		$.evolve({
			selectedId: findingId,
			isSheetOpen: true,
			reason: Field.init(),
			isReasonSubmitted: false,
		}),
	ClickedAdvisoryLink: ($) => $.model,
	ClosedSheet: ($) => $.evolve({ isSheetOpen: false }),
	ChangedReason: ($, { value }) => $.evolve({ reason: Field.changedValue($.model.reason, value) }),
	BlurredReason: ($) => $.evolve({ reason: Field.blurredControl($.model.reason) }),
	ClickedTriage: ($, { status }) => {
		const state = viewStateOf($.model, $.props, $.queries)
		const finding = selectedFindingOf(state)
		if (finding === null || !canManage(state) || $.model.savingStatus !== null) return $.model
		const reason = Str.trim($.model.reason.value)
		// Reopening needs no reason; setting a finding aside does.
		if (status !== "open" && reasonErrorOf(reason) !== null) return $.evolve({ isReasonSubmitted: true })
		return $.evolve({ isReasonSubmitted: true, savingStatus: status }).run(
			TriageDependencyFinding.make({ findingId: finding.id, status, reason }).pipe(
				Command.match({
					onSuccess: (saved) => Msg.SucceededTriage({ finding: saved }),
					onFailure: (failure) => Msg.FailedTriage({ failure }),
				}),
			),
		)
	},
	// The findings read again (the Command's tags), so the sheet shows the new status.
	SucceededTriage: ($, { finding }) =>
		$.evolve({ savingStatus: null, isReasonSubmitted: false, reason: Field.init() }).run(
			toast("success", TRIAGE_TOAST[triageStatusOf(finding.status)], finding.packageName),
		),
	FailedTriage: ($, { failure }) =>
		$.evolve({ savingStatus: null }).run(toast("error", failure.title, failure.message)),
	ClosedRailSheet: ($) => $.run(CloseRailSheet.make({})),
}
