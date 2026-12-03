// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The new page builder on fixture data, for its tests and lab entries: no API, no writes. */
import { Component } from "@effect/ui"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { slugFromName } from "@maple/domain/status-page"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Option, String as Str } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ListMonitors } from "../../../queries/alerts-core"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BUILDER_NOW, type BuilderCase } from "../builder-states"
import { ENGINEER } from "../list-states"
import { seedPicker } from "../shared/picker"
import { RetryBuilderMonitors, seededBuilderPage } from "./BuilderPage"
import {
	CreateBuilderMonitor,
	CreateBuilderPage,
	FetchBuilderPreview,
	FocusBuilderField,
	SetBuilderCustomDomain,
	TrackBuilderMonitorCreated,
	TrackPageCreated,
} from "./messages"
import { type BuilderModel, canSubmit, seedRows } from "./state"

export const BUILDER_ORG_KEY = "b00995ea1f46"

/** The monitors read's answer; `null` never answers (still loading). */
export type FixtureMonitors = Effect.Effect<ReadonlyArray<V2UptimeMonitor>, LoadFailure> | null

const fixtureData = (monitors: FixtureMonitors, grants: ReadonlyArray<Policy.Permission>) =>
	Layer.mergeAll(
		ListMonitors.toLayer(() => monitors ?? Effect.never),
		ReadSessionGrants.toLayer(() => Effect.succeed(grants)),
		RetryBuilderMonitors.toLayer(() => Effect.void),
		FetchBuilderPreview.toLayer(() => Effect.never),
		CreateBuilderMonitor.toLayer(() => Effect.never),
		CreateBuilderPage.toLayer(() => Effect.never),
		SetBuilderCustomDomain.toLayer(() => Effect.never),
		TrackPageCreated.toLayer(() => Effect.void),
		TrackBuilderMonitorCreated.toLayer(() => Effect.void),
		FocusBuilderField.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const builderFixtureLayer = (monitors: FixtureMonitors, grants: ReadonlyArray<Policy.Permission>) =>
	Layer.mergeAll(
		fixtureData(monitors, grants),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The builder's props in `orgId` at UTC on a desktop viewport, on the method `setup`. */
export const builderFixtureProps = (orgId: string, setup: "agent" | "manual" | null) => ({
	setup,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** A state's method: the builder unless the case says otherwise. */
export const setupOf = (c: BuilderCase) => (c.setup === undefined ? "manual" : c.setup)

/** A state's read answer. */
export const monitorsOfCase = (c: BuilderCase): FixtureMonitors =>
	c.monitors === undefined
		? null
		: "ok" in c.monitors
			? Effect.succeed(c.monitors.ok)
			: Effect.fail(c.monitors.failed)

/** A state's Model, as the messages that reach it would leave it. */
export const builderSeedOf = (c: BuilderCase): Partial<BuilderModel> => {
	const monitors = c.monitors !== undefined && "ok" in c.monitors ? c.monitors.ok : null
	const rows = monitors === null ? [] : seedRows(monitors)
	const name = c.name ?? ""
	const typedSlug = c.slug === undefined ? "" : Str.toLowerCase(Str.trim(c.slug))
	const base: BuilderModel = {
		...BUILDER_SEED_BASE,
		isSeeded: monitors !== null,
		rows,
		name,
		slug: typedSlug === "" ? slugFromName(name) : typedSlug,
		isSlugEdited: typedSlug !== "",
		customDomain: c.customDomain ?? "",
		openKey: c.openFirstRow === true ? (rows[0]?.key ?? null) : null,
		isAddOpen: c.addSheet === true,
		addPicker:
			c.addSheet === true
				? seedPicker(
						Arr.filter(
							monitors ?? [],
							(monitor) => !Arr.some(rows, (row) => row.form.monitorId === monitor.id),
						),
						false,
					)
				: BUILDER_SEED_BASE.addPicker,
		addSession: c.addSheet === true ? 1 : 0,
	}
	const grants = c.grants ?? ENGINEER
	if (c.submitting !== undefined)
		return canSubmit(base, grants)
			? { ...base, submitting: c.submitting }
			: { ...base, isNameTouched: true }
	if (c.slugTaken === true) return { ...base, takenSlug: base.slug }
	return base
}

const BUILDER_SEED_BASE: BuilderModel = {
	nowMs: BUILDER_NOW,
	isSeeded: false,
	createdMonitors: [],
	name: "",
	slug: "",
	orgKey: Option.some(BUILDER_ORG_KEY),
	customDomain: "",
	isSlugEdited: false,
	isNameTouched: false,
	rows: [],
	nextKey: 1,
	openKey: null,
	groupQuery: "",
	isAddOpen: false,
	addPicker: seedPicker([], false),
	addSession: 0,
	preset: "default",
	appearance: "auto",
	previewScheme: "light",
	previewGeneration: 0,
	previewShown: 0,
	previewHistory: [],
	isPreviewLoading: false,
	previewFailure: null,
	submitting: null,
	createFailure: null,
	takenSlug: null,
}

/** The page seeded as `seed`, with the real app requests, for the shell lab's island. */
export const builderIslandFixturePage = (
	monitors: FixtureMonitors,
	grants: ReadonlyArray<Policy.Permission>,
	seed: Partial<BuilderModel>,
) => seededBuilderPage(seed).pipe(Component.provide([fixtureData(monitors, grants), ...appRequestsLayer]))
