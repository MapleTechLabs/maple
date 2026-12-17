import {
	SMART_ALERTS_MAX_DESTINATIONS,
	type V2SmartAlertsSettings,
	type V2SmartAlertsSettingsParams,
} from "@maple/domain/http/v2"
import { AlertDestinationId } from "@maple/primitives"
import { Array as Arr, Schema } from "effect"

// Where Smart Alerts sends what it decides, as the page's form edits it.

/** The two lists: pages (and their updates), and warnings that page no one. */
export const SettingsRow = Schema.Literals(["pages", "warnings"])
export type SettingsRow = typeof SettingsRow.Type

export const SETTINGS_ROWS: ReadonlyArray<SettingsRow> = ["pages", "warnings"]

export const SettingsDraft = Schema.Struct({
	pages: Schema.Array(AlertDestinationId),
	warnings: Schema.Array(AlertDestinationId),
})
export type SettingsDraft = typeof SettingsDraft.Type

export const draftOfSettings = (settings: V2SmartAlertsSettings): SettingsDraft => ({
	pages: settings.page_destination_ids,
	warnings: settings.warning_destination_ids,
})

/** What Save sends: both lists, each replacing what is stored. */
export const paramsOfDraft = (draft: SettingsDraft): V2SmartAlertsSettingsParams => ({
	page_destination_ids: draft.pages,
	warning_destination_ids: draft.warnings,
})

const hasSameIds = (a: ReadonlyArray<AlertDestinationId>, b: ReadonlyArray<AlertDestinationId>): boolean =>
	a.length === b.length && Arr.every(a, (id) => b.includes(id))

/** Order is not part of the setting: removing a destination and adding it back is no edit. */
export const isSameDraft = (a: SettingsDraft, b: SettingsDraft): boolean =>
	hasSameIds(a.pages, b.pages) && hasSameIds(a.warnings, b.warnings)

export const isDraftEmpty = (draft: SettingsDraft): boolean =>
	draft.pages.length === 0 && draft.warnings.length === 0

/** A list at the API's limit takes no more. */
export const isRowFull = (ids: ReadonlyArray<AlertDestinationId>): boolean =>
	ids.length >= SMART_ALERTS_MAX_DESTINATIONS

/** `id` added to `row`, unless it is there already or the row is full. */
export const withDestination = (
	draft: SettingsDraft,
	row: SettingsRow,
	id: AlertDestinationId,
): SettingsDraft =>
	draft[row].includes(id) || isRowFull(draft[row]) ? draft : { ...draft, [row]: [...draft[row], id] }

export const withoutDestination = (
	draft: SettingsDraft,
	row: SettingsRow,
	id: AlertDestinationId,
): SettingsDraft => ({ ...draft, [row]: Arr.filter(draft[row], (kept) => kept !== id) })
