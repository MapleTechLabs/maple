import type { Query } from "effect/ui"
/**
 * The shell's reads as update steps (pure): when the sidebar's boot reads go out, the on-call pill's
 * schedule, the org's surfaces, sources and namespaces, and how each org-stamped answer lands.
 */
import { Number as Num, Array as Arr, Effect, Equal, Option, Record as Rec } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { integrationsAnswered, PENDING_INTEGRATIONS, settledSurfaces } from "../../data/infra-surfaces"
import type { Resources } from "../../platform/resources"
import {
	isNoSchedulesFresh,
	ONCALL_WAKE_MIN_MS,
	type OnCallSnapshot,
	scheduleAfterAnswer,
	scheduleAfterFailure,
} from "./oncall"
import { loadInfraSurfaces, loadMigrationStatus, loadNamespaces, loadOnCall, loadSources } from "./effects"
import { ShellMessage, ShellOut } from "./message"
import {
	DashboardsData,
	InfraPresenceData,
	NamespacesData,
	OnCallData,
	type ShellState,
	shellProbe,
	SourcesData,
} from "./state"
import { saveInfraSurfaces, saveNoSchedules } from "./storage"

/** One piece of the shell's work: an Effect answering with its next message. */
export interface ShellWork {
	readonly name: string
	/** The query cache comes from the root runtime with each run. */
	readonly effect: Effect.Effect<ShellMessage, never, Resources | Query.Cache>
}

/** The shell's next state, the work to run and what it reports to the root. */
export interface ShellStep {
	readonly model: ShellState
	readonly work: ReadonlyArray<ShellWork>
	readonly out?: ShellOut
}

export const stayShell = (
	model: ShellState,
	work: ReadonlyArray<ShellWork> = [],
	out?: ShellOut,
): ShellStep => (out === undefined ? { model, work } : { model, work, out })

export const work = (name: string, effect: ShellWork["effect"]): ShellWork => ({ name, effect })

/** A write that reports nothing. */
export const write = <E>(name: string, effect: Effect.Effect<unknown, E>): ShellWork =>
	work(name, Effect.as(Effect.ignore(effect), ShellMessage.Completed()))

/** Runs `next` on the step's state, keeping the work of both; the later report wins. */
export const thenShell = (step: ShellStep, next: (model: ShellState) => ShellStep): ShellStep => {
	const after = next(step.model)
	const out = after.out ?? step.out
	return stayShell(after.model, [...step.work, ...after.work], out)
}

/**
 * The on-call pill: read with the sidebar and again when due, the last answer staying up. A
 * forced read skips the org's cached "no schedules" answer (a schedule was just written).
 */
export const readOnCall = (model: ShellState, isForced = false): ShellStep =>
	Option.match(Option.all([model.maybeOrgId, AsyncData.revalidateOrLoad(model.onCall)]), {
		onNone: () => stayShell(model),
		onSome: ([orgId, onCall]) =>
			stayShell({ ...model, onCall, onCallNextReadAtMs: null }, [
				work(
					"LoadOnCall",
					loadOnCall(orgId, isForced ? null : (model.noScheduleOrgs[orgId] ?? null)),
				),
			]),
	})

/**
 * `useInfraSurfaces`: the last hour's presence probe and every integration status, once. A refresh
 * (a page's reload) reads again while the last answer stays up, and retries a failed probe.
 */
export const requestInfraSurfaces = (model: ShellState, isRefresh: boolean): ShellStep => {
	const next: Option.Option<ShellState["infraPresence"]> = isRefresh
		? AsyncData.revalidateOrLoad(model.infraPresence)
		: AsyncData.isIdle(model.infraPresence)
			? Option.some(InfraPresenceData.Loading())
			: Option.none()
	return Option.match(Option.all([model.maybeOrgId, next]), {
		onNone: () => stayShell(model),
		onSome: ([orgId, infraPresence]) =>
			stayShell({ ...model, infraPresence }, [work("LoadInfraSurfaces", loadInfraSurfaces(orgId))]),
	})
}

/**
 * What the sidebar reads once it mounts: always on desktop, but below `md` only when its sheet
 * first opens (a closed sheet renders nothing).
 */
export const requestSidebarData = (model: ShellState): ShellStep => {
	if (model.hasRequestedSidebarData || Option.isNone(model.maybeOrgId)) return stayShell(model)
	return thenShell(thenShell(requestInfraSurfaces(model, false), readOnCall), (next) =>
		stayShell({ ...next, hasRequestedSidebarData: true, dashboards: DashboardsData.Loading() }),
	)
}

/** A shell route rendered for a signed-in org: the sidebar's boot reads go out once per org. */
export const enterOrg =
	(orgId: string) =>
	(model: ShellState): ShellStep => {
		if (Option.contains(model.maybeOrgId, orgId)) return stayShell(model)
		// Nothing read for the previous org carries over.
		const entered: ShellState = {
			...model,
			maybeOrgId: Option.some(orgId),
			hasRequestedSidebarData: false,
			infraPresence: InfraPresenceData.Idle(),
			integrations: PENDING_INTEGRATIONS,
			isInfraConfirmed: false,
			dashboards: DashboardsData.Idle(),
			alertsInboxCount: null,
			// Without a previous org this is what the root started with: null, or a lab's row.
			migrationStatus: Option.isNone(model.maybeOrgId) ? model.migrationStatus : null,
			onCall: OnCallData.Idle(),
			onCallNextReadAtMs: null,
			onCallBackoffMs: 0,
			namespaces: NamespacesData.Idle(),
			sources: SourcesData.Idle(),
			lastApiTrace: null,
		}
		return entered.isMobile ? stayShell(entered) : requestSidebarData(entered)
	}

/** An answer: schedule the next read, and remember (or forget) that the org has no schedules. */
export const onCallAnswered = (
	model: ShellState,
	answer: Readonly<{ orgId: string; snapshot: OnCallSnapshot; readAtMs: number; isFromCache: boolean }>,
): ShellStep => {
	const { orgId, snapshot, readAtMs, isFromCache } = answer
	if (!Option.contains(model.maybeOrgId, orgId)) return stayShell(model)
	const next = scheduleAfterAnswer(snapshot, readAtMs, model.onCallBackoffMs)
	const isEmpty = snapshot.shifts.length === 0
	const wasEmpty = model.noScheduleOrgs[orgId] !== undefined
	return stayShell(
		{
			...model,
			onCall: OnCallData.Success({ data: snapshot }),
			onCallNowMs: readAtMs,
			onCallNextReadAtMs: next.nextReadAtMs,
			onCallBackoffMs: next.backoffMs,
			noScheduleOrgs: isFromCache
				? model.noScheduleOrgs
				: isEmpty
					? Rec.set(model.noScheduleOrgs, orgId, readAtMs)
					: Rec.remove(model.noScheduleOrgs, orgId),
		},
		isFromCache
			? []
			: isEmpty
				? [write("SaveNoSchedules", saveNoSchedules(orgId, readAtMs))]
				: wasEmpty
					? [write("SaveNoSchedules", saveNoSchedules(orgId, null))]
					: [],
	)
}

/** A failed read keeps the last good answer up and retries with backoff. */
export const onCallFailed = (model: ShellState, orgId: string, failedAtMs: number): ShellStep => {
	if (!Option.contains(model.maybeOrgId, orgId)) return stayShell(model)
	const next = scheduleAfterFailure(failedAtMs, model.onCallBackoffMs)
	return stayShell({
		...model,
		onCall: Option.match(AsyncData.getData(model.onCall), {
			onNone: () => OnCallData.Failure({ error: "Failed" }),
			onSome: (data) => OnCallData.Success({ data }),
		}),
		onCallNowMs: failedAtMs,
		onCallNextReadAtMs: next.nextReadAtMs,
		onCallBackoffMs: next.backoffMs,
	})
}

/**
 * Back in view or focus: move the pill's clock, and read again if the last event is a minute old.
 * An org without schedules is asked again once that answer has aged.
 */
export const onCallWoke = (model: ShellState, nowMs: number): ShellStep =>
	Option.match(Option.all([model.maybeOrgId, AsyncData.getData(model.onCall)]), {
		onNone: () => stayShell(model),
		onSome: ([orgId, data]) => {
			if (data.shifts.length === 0)
				return isNoSchedulesFresh(model.noScheduleOrgs[orgId], nowMs)
					? stayShell(model)
					: readOnCall(model)
			const moved = { ...model, onCallNowMs: nowMs }
			return Num.subtract(nowMs, model.onCallNowMs) >= ONCALL_WAKE_MIN_MS
				? readOnCall(moved)
				: stayShell(moved)
		},
	})

/** A page wrote a schedule or override: the org may have its first schedule now. */
export const onCallChanged = (model: ShellState): ShellStep =>
	Option.match(model.maybeOrgId, {
		onNone: () => stayShell(model),
		onSome: (orgId) =>
			thenShell(
				readOnCall({ ...model, noScheduleOrgs: Rec.remove(model.noScheduleOrgs, orgId) }, true),
				(next) => stayShell(next, [write("SaveNoSchedules", saveNoSchedules(orgId, null))]),
			),
	})

/** The org's sources, once; a refresh re-reads while the last answer stays up. */
export const requestSources = (model: ShellState, isRefresh: boolean): ShellStep =>
	Option.match(
		Option.all([
			model.maybeOrgId,
			(isRefresh ? AsyncData.revalidateOrLoad : AsyncData.loadIfMissing)(model.sources),
		]),
		{
			onNone: () => stayShell(model),
			onSome: ([orgId, sources]) =>
				stayShell({ ...model, sources }, [work("LoadSources", loadSources(orgId, isRefresh))]),
		},
	)

export const readMigrationStatus = (model: ShellState): ShellStep =>
	Option.match(model.maybeOrgId, {
		onNone: () => stayShell(model),
		onSome: (orgId) => stayShell(model, [work("LoadMigrationStatus", loadMigrationStatus(orgId))]),
	})

/**
 * The namespace list reads with each menu open (cached while the snapped window holds). Listed
 * names stay up while it reads; only a first read shows the spinner.
 */
export const readNamespaces = (model: ShellState): ShellStep =>
	Option.match(model.maybeOrgId, {
		onNone: () => stayShell(model),
		onSome: (orgId) =>
			stayShell(
				AsyncData.isSuccess(model.namespaces)
					? model
					: { ...model, namespaces: NamespacesData.Loading() },
				[work("LoadNamespaces", loadNamespaces(orgId))],
			),
	})

/** An org-stamped answer applies only while the shell is still on that org. */
export const forOrg = (
	model: ShellState,
	orgId: string,
	apply: (model: ShellState) => ShellState,
): ShellStep => stayShell(Option.contains(model.maybeOrgId, orgId) ? apply(model) : model)

const sameSurfaces = Arr.makeEquivalence(Equal.equals)

/** A probe or status answer for the org; the last status to answer tells the pages. */
export const surfacesAnswered = (
	model: ShellState,
	orgId: string,
	apply: (model: ShellState) => ShellState,
): ShellStep => {
	// A late answer for an org the shell has left must not file this org's set under it.
	if (!Option.contains(model.maybeOrgId, orgId)) return stayShell(model)
	const applied = apply(model)
	const settled = settledSurfaces(shellProbe(applied), applied.integrations)
	const remembered = applied.rememberedSurfaces[orgId]
	const remembers = settled !== null && (remembered === undefined || !sameSurfaces(remembered, settled))
	const next: ShellState =
		remembers && settled !== null
			? { ...applied, rememberedSurfaces: Rec.set(applied.rememberedSurfaces, orgId, settled) }
			: applied
	const writes =
		remembers && settled !== null ? [write("SaveInfraSurfaces", saveInfraSurfaces(orgId, settled))] : []
	return stayShell(
		next,
		writes,
		!integrationsAnswered(model.integrations) && integrationsAnswered(next.integrations)
			? ShellOut.SettledInfraSurfaces()
			: undefined,
	)
}
