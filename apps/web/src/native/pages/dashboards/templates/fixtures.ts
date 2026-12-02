// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The template gallery on fixture data, for its tests and lab entries: no API, no warehouse, no writes. */
import type * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Stream } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	ListDashboardTemplates,
	PreviewDashboardTemplate,
	ReadTemplateReadiness,
	ReadTemplateTile,
} from "../../../queries/dashboard-templates"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ENGINEER, PREVIEW, TEMPLATES_NOW, type TemplatesCase } from "../templates-states"
import { filledParametersOf } from "./data"
import type { TemplatesModel } from "./def"
import { AwaitCreatedDashboard, CreateFromTemplate, RetryTemplates } from "./messages"
import { seededTemplatesPage } from "./TemplatesPage"

const TILE_FAILURE = { title: null, message: "The warehouse timed out", kind: "runtime" } as const

/** The reads each case answers; what it leaves out never answers (still loading). */
const fixtureData = (c: TemplatesCase) =>
	Layer.mergeAll(
		ListDashboardTemplates.toLayer(() =>
			c.templates === undefined
				? Effect.never
				: c.templates === "failed"
					? Effect.fail(toLoadFailure(new Error("down")))
					: Effect.succeed(c.templates),
		),
		ReadTemplateReadiness.toLayer(() =>
			c.metrics === undefined ? Effect.never : Effect.succeed(c.metrics),
		),
		PreviewDashboardTemplate.toLayer(() =>
			c.preview === undefined || c.preview === "loading" ? Effect.never : Effect.succeed(PREVIEW),
		),
		ReadTemplateTile.toLayer(() =>
			c.preview === "tiles-failed" ? Effect.fail(TILE_FAILURE) : Effect.never,
		),
		// The Foldkit baselines draw before the theme and the chart library are read.
		ReadThemeColors.toLayer(() => Stream.never),
		LoadChartRuntime.toLayer(() => Effect.never),
		ReadSessionGrants.toLayer(() =>
			Effect.succeed<ReadonlyArray<Policy.Permission>>(c.grants ?? ENGINEER),
		),
		RetryTemplates.toLayer(() => Effect.void),
		CreateFromTemplate.toLayer(() => Effect.never),
		AwaitCreatedDashboard.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const templatesFixtureLayer = (c: TemplatesCase) =>
	Layer.mergeAll(
		fixtureData(c),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The gallery's props in `orgId` at UTC, with a session, on a desktop or (`isBelowLg`) a narrow viewport. */
export const templatesFixtureProps = (orgId: string, c: TemplatesCase = {}) => ({
	search: c.template === undefined ? {} : { template: c.template },
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: c.isBelowLg === true ? { ...DESKTOP_MEDIA, isBelowLg: true } : DESKTOP_MEDIA,
})

/** A case's Model: the clock, the search and filter, the form, and an armed preview when it has one. */
export const seedOf = (c: TemplatesCase): Partial<TemplatesModel> => {
	const parameters = c.parameters ?? {}
	return {
		routeTemplate: c.template ?? null,
		armingFor: c.template ?? null,
		nowMs: TEMPLATES_NOW,
		searchDraft: c.query ?? "",
		query: c.query ?? "",
		filter: c.filter ?? "all",
		parameters,
		isCreating: c.isCreating ?? false,
		isPreviewArmed: c.preview !== undefined,
		previewArgs:
			c.preview === undefined || c.template === undefined
				? null
				: { templateId: c.template, parameters: filledParametersOf(parameters) },
	}
}

/** The page seeded as `c`, with the real app requests, for the shell lab's island. */
export const templatesIslandFixturePage = (c: TemplatesCase) =>
	seededTemplatesPage(seedOf(c)).pipe(Component.provide([fixtureData(c), ...appRequestsLayer]))
