/** The Settings tab's Retention section: what a source keeps, as stored and as edited. */
import {
	type V2RetentionPolicy,
	V2RetentionSource,
	type V2Source,
	type V2SourceRetentionUpdateParams,
} from "@maple/domain/http/v2"
import { RETENTION_SIGNALS, type RetentionSignal } from "@maple/domain/retention"
import type { SourceId } from "@maple/primitives"
import { Array as Arr, Option, Schema } from "effect"

/** What a source sets per signal: a period, or `null` to follow the organization. */
export const RetentionSet = V2RetentionSource.fields.set
export type RetentionSet = typeof RetentionSet.Type

/** The section's edit: `draft` is `null` while untouched (it follows what is stored). */
export const RetentionEdit = Schema.Struct({
	draft: Schema.NullOr(RetentionSet),
	isSaving: Schema.Boolean,
	/** The save also sent the source's own PATCH, whose toast covers both. */
	savedWithSource: Schema.Boolean,
	/** Retention saved while the source's answer was still due, so a failed source says so. */
	savedAlongside: Schema.Boolean,
})
export type RetentionEdit = typeof RetentionEdit.Type

export const initRetentionEdit = (): RetentionEdit => ({
	draft: null,
	isSaving: false,
	savedWithSource: false,
	savedAlongside: false,
})

/** A select's value for following the organization. */
export const INHERIT = "inherit"

const NOTHING_SET: RetentionSet = {
	traces: null,
	logs: null,
	metrics: null,
	sessions: null,
	events: null,
	profiles: null,
}

/** What `sourceId` sets, as stored: a source the policy does not list follows the organization. */
export const storedSet = (policy: V2RetentionPolicy, sourceId: SourceId): RetentionSet =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(policy.sources, (source) => source.source_id === sourceId),
			(source) => source.set,
		),
		() => NOTHING_SET,
	)

/** The draft as shown: the edit, else what is stored. */
export const draftOf = (edit: RetentionEdit, policy: V2RetentionPolicy, sourceId: SourceId): RetentionSet =>
	edit.draft ?? storedSet(policy, sourceId)

/** The signals a source can send: `null` allows every one. */
export const signalsOf = (source: V2Source): ReadonlyArray<RetentionSignal> =>
	source.allowed_signals === null
		? RETENTION_SIGNALS
		: Arr.filter(RETENTION_SIGNALS, (signal) => source.allowed_signals?.includes(signal) === true)

/** The period a signal keeps: the source's own, else the organization's. */
export const effectiveDays = (
	policy: V2RetentionPolicy,
	set: RetentionSet,
	signal: RetentionSignal,
): number => set[signal] ?? policy.organization.days[signal]

/** The signals the draft changes from what is stored; none until the policy has loaded. */
export const changedSignals = (
	edit: RetentionEdit,
	policy: V2RetentionPolicy | null,
	sourceId: SourceId,
): ReadonlyArray<RetentionSignal> => {
	const draft = edit.draft
	if (policy === null || draft === null) return []
	const stored = storedSet(policy, sourceId)
	return Arr.filter(RETENTION_SIGNALS, (signal) => draft[signal] !== stored[signal])
}

/** The PATCH for the changed signals: `null` follows the organization again. */
export const retentionPatch = (
	edit: RetentionEdit,
	policy: V2RetentionPolicy,
	sourceId: SourceId,
): V2SourceRetentionUpdateParams => {
	const draft = draftOf(edit, policy, sourceId)
	const none: V2SourceRetentionUpdateParams = {}
	return Arr.reduce(changedSignals(edit, policy, sourceId), none, (patch, signal) => ({
		...patch,
		[signal]: draft[signal],
	}))
}
