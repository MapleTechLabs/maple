/**
 * The shell's work, each a plain Effect answering with one `ShellMessage`: its reads (infra
 * surfaces, sources, namespaces, on call), the version probe, the billing portal, focus moves and
 * the leave-the-app writes. The root runs them with its resources.
 */
import { CustomerPortalRequest, InfraPresenceRequest } from "@maple/domain/http"
import { formatWarehouseDateTime, snapRangeForCache } from "@maple/query-client"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Number as Num, Array as Arr, Clock, Effect, Option, Record as Rec } from "effect"
import { lastHourWindow } from "../../data/infra-surfaces"
import { loadServicesFacets } from "../../queries/overview"
import { SessionTenant } from "../../data/session-tenant"
import { listOnCallSchedules } from "../../pages/alerts/model/shared/oncall-schedules"
import { sidebarBadge } from "../../pages/migration/derive"
import { SAVE_SHORTCUT_ATTRIBUTE } from "../../kit/save-bar"
import { readQuery } from "../../queries/define"
import { clearPersistedQueries } from "../../queries/persistence"
import { GetMigration } from "../../queries/migration"
import { ListSources } from "../../queries/sources"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { clearSessionToken } from "../../platform/auth-api"
import { clearLastApiTrace } from "../../platform/last-api-trace"
import { readEffectiveTimeZone } from "../../platform/time-zone"
import { isNoSchedulesFresh } from "./oncall"
import { ShellMessage } from "./message"
import { deployedCommit } from "./version"

/** Every failure collapses to a fallback: the nav shows what it would without the answer. */
const failed =
	<A>(message: A) =>
	<B, E, R>(effect: Effect.Effect<B, E, R>): Effect.Effect<A | B, never, R> =>
		Effect.orElseSucceed(effect, () => message)

const completed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.as(Effect.ignore(effect), ShellMessage.Completed())

/** Leaves the app for `url` (a full load). */
const leaveFor = (url: string) => Effect.sync(() => window.location.assign(url))

/** The last hour's presence probe and every integration status, in one request. */
export const loadInfraSurfaces = (orgId: string) =>
	Effect.gen(function* () {
		const nowMs = yield* Clock.currentTimeMillis
		const window = lastHourWindow(nowMs)
		const response = yield* (yield* MapleInternalApiClient).integrations.infraSurfaces({
			payload: new InfraPresenceRequest({ startTime: window.startTime, endTime: window.endTime }),
		})
		return ShellMessage.SucceededLoadInfraSurfaces({
			orgId,
			maybeSurfaces: Option.fromNullOr(response.surfaces),
			integrations: Rec.map(response.integrations, (isConnected) => isConnected === true),
			isComplete:
				response.surfaces !== null &&
				Rec.every(response.integrations, (isConnected) => isConnected !== null),
		})
	}).pipe(failed(ShellMessage.FailedLoadInfraSurfaces({ orgId })))

/** The org's sources for the top bar's source link; a refresh re-reads past the cache. */
export const loadSources = (orgId: string, isRefresh: boolean) =>
	readQuery(ListSources, { orgId }, isRefresh).pipe(
		Effect.map((sources) => ShellMessage.SucceededLoadSources({ orgId, sources })),
		failed(ShellMessage.FailedLoadSources({ orgId })),
	)

/** Whose turn the org's migration is; it shares the page's cached read. A failed read keeps what stands. */
export const loadMigrationStatus = (orgId: string) =>
	Effect.gen(function* () {
		const migration = yield* readQuery(GetMigration, { orgId, id: null }, false)
		const nowMs = yield* Clock.currentTimeMillis
		return ShellMessage.UpdatedMigrationStatus({ orgId, status: sidebarBadge(migration, nowMs) })
	}).pipe(failed(ShellMessage.Completed()))

/** The snapped 24 h services facets probe the overview runs, so an answer it already has is reused. */
export const loadNamespaces = (orgId: string) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		const range = snapRangeForCache({
			startTime: formatWarehouseDateTime(
				Num.subtract(now, Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
			),
			endTime: formatWarehouseDateTime(now),
		})
		const response = yield* loadServicesFacets(orgId, range)
		const namespaces = Arr.filter(
			Arr.map(response.data.namespaces, (facet) => facet.name),
			(name) => name !== "",
		)
		return ShellMessage.SucceededLoadNamespaces({ orgId, namespaces })
	}).pipe(failed(ShellMessage.FailedLoadNamespaces({ orgId })))

/** The org's schedules and who holds each now; an org whose "no schedules" answer is fresh is not asked. */
export const loadOnCall = (orgId: string, noSchedulesCheckedAtMs: number | null) =>
	Effect.gen(function* () {
		const readAtMs = yield* Clock.currentTimeMillis
		if (isNoSchedulesFresh(noSchedulesCheckedAtMs ?? undefined, readAtMs))
			return ShellMessage.SucceededLoadOnCall({
				orgId,
				readAtMs,
				isFromCache: true,
				snapshot: { userId: "", viewerTimeZone: "UTC", shifts: [] },
			})
		const tenant = yield* (yield* SessionTenant).get
		const schedules = yield* listOnCallSchedules
		const viewerTimeZone = yield* readEffectiveTimeZone
		return ShellMessage.SucceededLoadOnCall({
			orgId,
			readAtMs,
			isFromCache: false,
			snapshot: {
				userId: tenant.userId,
				viewerTimeZone,
				shifts: Arr.map(schedules, (schedule) => ({
					scheduleName: schedule.name,
					userId: schedule.on_call_now?.user_id ?? null,
					endsAtMs: schedule.on_call_now === null ? null : toEpochMs(schedule.on_call_now.ends_at),
				})),
			},
		})
	}).pipe(
		Effect.catch(() =>
			Effect.map(Clock.currentTimeMillis, (failedAtMs) =>
				ShellMessage.FailedLoadOnCall({ orgId, failedAtMs }),
			),
		),
	)

/** The deployed commit; a hidden tab reports nothing. */
export const checkDeployedCommit = Effect.suspend(() =>
	document.hidden ? Effect.succeed(Option.none<string>()) : deployedCommit,
).pipe(Effect.map((maybeCommit) => ShellMessage.CheckedDeployedCommit({ maybeCommit })))

export const reloadPage = completed(Effect.sync(() => window.location.reload()))

/** `openCustomerPortal({ returnUrl: location.href })`: Autumn's portal URL, then there. */
export const openCustomerPortal = Effect.gen(function* () {
	const client = yield* MapleInternalApiClient
	const returnUrl = yield* Effect.sync(() => window.location.href)
	const portal = yield* client.billing.openCustomerPortal({
		payload: new CustomerPortalRequest({ returnUrl }),
	})
	yield* leaveFor(portal.url)
	return ShellMessage.CompletedOpenCustomerPortal()
}).pipe(
	Effect.catch((error) =>
		Effect.succeed(
			ShellMessage.FailedOpenCustomerPortal({
				message: displayError(error).message,
			}),
		),
	),
)

/** The guest menu's log out: drop the self-hosted token and reload into `/sign-in`. */
export const logOut = completed(
	Effect.andThen(
		Effect.andThen(
			Effect.andThen(Effect.sync(clearLastApiTrace), clearPersistedQueries),
			clearSessionToken,
		),
		leaveFor("/sign-in"),
	),
)

/** Moves DOM focus to the element, as Base UI does for the open popup and its items. */
export const focusElement = (id: string) =>
	completed(
		Effect.sync(() => {
			const element = document.getElementById(id)
			if (element instanceof HTMLElement) element.focus({ preventScroll: true })
		}),
	)

/** Arrow keys walk the open menu's items in DOM order, wrapping like Base UI's `loop`. */
export const focusSiblingMenuItem = (popupId: string, step: number) =>
	completed(
		Effect.sync(() => {
			const popup = document.getElementById(popupId)
			const items = popup === null ? [] : [...popup.querySelectorAll<HTMLElement>('[role="menuitem"]')]
			const next = Option.match(
				Arr.findFirstIndex(items, (item) => item === document.activeElement),
				{
					onNone: () => (step > 0 ? 0 : Num.decrement(items.length)),
					onSome: (current) =>
						Num.remainder(Num.sum(Num.sum(current, step), items.length), items.length),
				},
			)
			items[next]?.focus({ preventScroll: true })
		}),
	)

/** A page tags its primary search `data-shortcut-focus="search"`: a field is focused, anything else clicked. */
export const focusShortcutSearch = completed(
	Effect.sync(() => {
		const target = document.querySelector('[data-shortcut-focus="search"]')
		if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
			target.focus()
			target.select()
		} else if (target instanceof HTMLElement) target.click()
	}),
)

/** Presses the save bar's Save, unless it is disabled or already saving. */
export const pressSaveBar = completed(
	Effect.sync(() => {
		const target = document.querySelector(`[data-${SAVE_SHORTCUT_ATTRIBUTE}]`)
		if (target instanceof HTMLButtonElement && !target.disabled) target.click()
	}),
)

export { completed }
