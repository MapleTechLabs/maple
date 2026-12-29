/**
 * The Settings tab: a menu of sections beside the open one. Basic settings and Appearance edit one
 * form with one save bar; each setting shows how it reads on the page.
 */
import { StatusPageIncidentImpact } from "@maple/domain"
import type { V2StatusPage } from "@maple/domain/http/v2"
import { DEFAULT_AUTO_INCIDENT_MESSAGE, DEFAULT_AUTO_INCIDENT_TITLE } from "@maple/domain/status-page"
import type { View } from "effect/ui"
import { cn } from "@maple/ui/lib/utils"
import { failureMessage } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option, Order, String as Str } from "effect"
import { absurd } from "effect/Function"
import { denialReason } from "../../../kit/session-grants"
import { IMPACT_LABEL } from "../model/shared/derive"
import {
	hasAppearanceIssues,
	hasPageFieldIssues,
	hasSettingsIssues,
	type SettingsForm,
	settingsFormOf,
	settingsIssues,
} from "../model/shared/form"
import { SLUG_TAKEN_MESSAGE } from "../model/shared/slug"
import { DangerRow, DangerZone } from "../../../kit/DangerZone"
import { GatedControl } from "../../../kit/GatedControl"
import { NavShell } from "../../../kit/NavShell"
import { SaveBar } from "../../../kit/SaveBar"
import { AdminOnlyNote, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import {
	publicAddressOf,
	publicPath,
	publicUrl,
	SETTINGS_SECTIONS,
	type SettingsSection as Section,
	statusPageHref,
} from "../api"
import { SelectField, TextareaField, TextField } from "../shared/Fields"
import { accessIssue, isAccessDirty } from "./access"
import { PREVIEW_FIELD_TARGETS } from "./core"
import { impactOptionDot } from "./incident-dialog-parts"
import { PREVIEWED_SECTIONS } from "./location"
import { EditorMessage as Msg } from "./messages"
import {
	canBreakGlass,
	canManage,
	configOf,
	type Ctx,
	failureOf,
	grantsModel,
	isSettingsDirty,
	orgKeyOf,
	pageUrlOf,
	settingsOf,
} from "./reads"
import type { H } from "./view"
import { AccessSaveBar, accessSaveContext, AccessSection } from "./view-access"
import { AppearanceSection, BrandingSection, LinksSection } from "./view-appearance"
import { SettingsPagePreview } from "./view-canvas"
import { CustomDomainSection } from "./view-domain"
import { JsonTab } from "./view-json"
import { RevealedToken } from "./view-live"
import { MonitorsSaveBar, MonitorsSection } from "./view-monitors"

type Run = View.Content<Msg> | string

const SECTION_LABEL = {
	basic: "Basic settings",
	monitors: "Monitors",
	appearance: "Appearance",
	advanced: "Advanced",
} as const satisfies Record<Section, string>

const SECTION_ICON = {
	basic: "GearIcon",
	monitors: "PulseIcon",
	appearance: "Palette2Icon",
	advanced: "CodeIcon",
} as const satisfies Record<Section, IconName>

const AUTO_INCIDENT_ENTRIES = [
	{ value: "off", label: "Off" },
	{ value: "draft", label: "Open a draft for me to publish" },
	{ value: "publish", label: "Open and publish an incident" },
]

const DELAY_MINUTES = [0, 2, 5, 10, 15, 30, 60]

const delayLabel = (minutes: number): string =>
	minutes === 0 ? "Right away" : `After ${minutes} ${minutes === 1 ? "minute" : "minutes"} down`

/** The delays offered, with the saved one among them when the API set another. */
const delayEntries = (value: string) =>
	Arr.map(Arr.sort(Arr.dedupe([...DELAY_MINUTES, Number(value)]), Order.Number), (minutes) => ({
		value: String(minutes),
		label: delayLabel(minutes),
	}))

const IMPACT_ENTRIES = Arr.map(StatusPageIncidentImpact.literals, (impact) => ({
	value: impact,
	label: IMPACT_LABEL[impact],
}))

/** The section's name, for the breadcrumb. */
export const sectionLabel = (section: Section): string => SECTION_LABEL[section]

/** The name the public page shows: the typed one, or the saved one while the field is empty. */
const nameShown = (form: SettingsForm, page: V2StatusPage): string =>
	Str.trim(form.name) === "" ? page.name : Str.trim(form.name)

/** The address in the Address hint: a link once it serves the saved page, plain text otherwise. */
const addressText = (h: H, page: V2StatusPage, url: string, isSaved: boolean): Run =>
	isSaved && page.visibility !== "internal" && !page.draft && Str.startsWith("http")(url)
		? TextLink(h, { href: url }).attrs({ target: "_blank", rel: "noopener" }).children(url)
		: url

/** The Address hint's first sentence: only a published public or password page is read there. */
const whereVisitorsRead = (h: H, page: V2StatusPage, url: string, isSaved: boolean): ReadonlyArray<Run> => {
	const address = addressText(h, page, url, isSaved)
	if (page.visibility === "internal")
		return ["Its address is ", address, ", but internal pages are not served there."]
	if (page.draft) return ["Visitors will read the page at ", address, " once it is published."]
	return ["Visitors read the page at ", address, "."]
}

/** The page's address for its `/_manage` path; none while the org key is still being derived. */
const manageAddress = (c: Ctx, page: V2StatusPage): Option.Option<string> =>
	Option.flatMap(pageUrlOf(c, page), (url) =>
		url === null ? publicAddressOf(orgKeyOf(c), page.slug) : Option.some(url),
	)

const PageSection = (h: H, c: Ctx, page: V2StatusPage, form: SettingsForm) => {
	const issues = settingsIssues(form)
	const isReadOnly = !canManage(c)
	return SettingsSection(
		h,
		{ id: "status-page-settings-page", framed: false, title: "Page", isLead: true },
		[
			VStack(h, { gap: "4" }).children(
				TextField(h, {
					id: PREVIEW_FIELD_TARGETS.name.id,
					label: "Name",
					value: form.name,
					isDisabled: isReadOnly,
					error: issues.name,
					hint: `Visitors see it in the browser tab and link previews as "${nameShown(form, page)} status", and in the page header when there is no logo. It also names the page in Maple.`,
					onInput: (value) => Msg.ChangedSetting({ field: "name", value }),
				}),
				TextField(h, {
					id: "status-page-slug",
					label: "Address",
					value: form.slug,
					isMono: true,
					isDisabled: isReadOnly,
					error:
						c.model.takenSlug !== null && c.model.takenSlug === form.slug
							? SLUG_TAKEN_MESSAGE
							: issues.slug,
					hint: [
						// Says where visitors read the page once the org key is known.
						...Option.match(orgKeyOf(c), {
							onNone: () => [],
							onSome: (orgKey) =>
								whereVisitorsRead(
									h,
									page,
									publicUrl(c.model.publicBaseUrl, orgKey, form.slug) ??
										publicPath(orgKey, form.slug),
									form.slug === page.slug,
								),
						}),
						" Each address belongs to one page in your organization; changing it moves the page and the old address stops working. A custom domain, below, serves the page at your own address instead.",
					],
					onInput: (value) => Msg.ChangedSetting({ field: "slug", value }),
				}),
				TextareaField(h, {
					id: "status-page-description",
					label: "Description",
					value: form.description,
					placeholder: "Live status of Acme's API, dashboard and integrations.",
					isDisabled: isReadOnly,
					hint: "Not shown on the page. Search engines and link previews in Slack, X and the like show it under the name. Left empty, they show the current status instead.",
					onInput: (value) => Msg.ChangedSetting({ field: "description", value }),
				}),
			),
		],
	)
}

/** Off hides them, unless one holds Save back: its problem must stay in sight. */
const showsAutoIncidentFields = (form: SettingsForm): boolean => {
	const issues = settingsIssues(form)
	return form.autoIncidents !== "off" || (issues.autoIncidentTitle ?? issues.autoIncidentMessage) !== null
}

/** What an automatic incident opens with, once the page opens any. */
const AutoIncidentFields = (h: H, c: Ctx, form: SettingsForm) => {
	const issues = settingsIssues(form)
	const isDisabled = !canManage(c)
	return [
		Grid(h, { sm: 2, gap: "4" }).children(
			SelectField(h, {
				id: "status-page-auto-incident-delay",
				label: "Open it",
				value: form.autoIncidentDelay,
				entries: delayEntries(form.autoIncidentDelay),
				isDisabled,
				hint: "An outage shorter than this opens none.",
				onInput: (value) => Msg.ChangedSetting({ field: "autoIncidentDelay", value }),
			}),
			SelectField(h, {
				id: "status-page-auto-incident-impact",
				label: "Impact",
				value: form.autoIncidentImpact,
				entries: IMPACT_ENTRIES,
				isDisabled,
				optionIcon: (value) => impactOptionDot(h, value),
				onInput: (value) => Msg.ChangedSetting({ field: "autoIncidentImpact", value }),
			}),
		),
		TextField(h, {
			id: "status-page-auto-incident-title",
			label: "Incident title",
			value: form.autoIncidentTitle,
			placeholder: DEFAULT_AUTO_INCIDENT_TITLE,
			isDisabled,
			error: issues.autoIncidentTitle,
			onInput: (value) => Msg.ChangedSetting({ field: "autoIncidentTitle", value }),
		}),
		TextareaField(h, {
			id: "status-page-auto-incident-message",
			label: "First update",
			value: form.autoIncidentMessage,
			placeholder: DEFAULT_AUTO_INCIDENT_MESSAGE,
			isDisabled,
			error: issues.autoIncidentMessage,
			hint: "{component} becomes the component's name. When checks pass again Maple resolves the incident, or moves it to Monitoring if someone posted an update.",
			onInput: (value) => Msg.ChangedSetting({ field: "autoIncidentMessage", value }),
		}),
	]
}

const BehaviourSection = (h: H, c: Ctx, form: SettingsForm) =>
	SettingsSection(h, { id: "status-page-settings-behaviour", title: "Behavior", framed: false }, [
		VStack(h, { gap: "4" }).children(
			SelectField(h, {
				id: "status-page-auto-incidents",
				label: "When a linked monitor goes down",
				value: form.autoIncidents,
				entries: AUTO_INCIDENT_ENTRIES,
				isDisabled: !canManage(c),
				hint: "A draft waits for you under Incidents; a published one shows on the page.",
				onInput: (value) => Msg.ChangedSetting({ field: "autoIncidents", value }),
			}),
			...(showsAutoIncidentFields(form) ? AutoIncidentFields(h, c, form) : []),
		),
	])

const code = (h: H, text: string) => h.code.class(typographyClass({ size: "xs", mono: true })).children(text)

const BreakGlassSection = (h: H, c: Ctx, page: V2StatusPage) => {
	const suffix = page.break_glass_token_suffix
	return SettingsSection(
		h,
		{
			id: "status-page-settings-break-glass",
			framed: false,
			title: "Break-glass token",
			description: [
				...Option.match(manageAddress(c, page), {
					onNone: (): ReadonlyArray<Run> => [
						"If Maple itself is down, post updates straight to the page with this token.",
					],
					onSome: (address): ReadonlyArray<Run> => [
						"If Maple itself is down, post updates straight to the page with this token at ",
						code(h, `${address}/_manage`),
						".",
					],
				}),
				" The page keeps serving from edge storage either way.",
			],
		},
		[
			VStack(h, { gap: "3" }).children(
				HStack(h, { gap: "3", justify: "between", wrap: true }).children(
					Typography(h, { size: "sm", as: "p" }).children(
						suffix === null
							? [Typography(h, { tone: "muted" }).children("No token issued")]
							: ["Active token ending in ", code(h, suffix)],
					),
					canBreakGlass(c) &&
						HStack(h, { gap: "2" }).children(
							suffix !== null &&
								Button(h, { size: "sm", variant: "destructive-outline" }, ["Revoke"]).on(
									"click",
									Msg.ClickedRevokeToken(),
								),
							Button(
								h,
								{
									size: "sm",
									variant: "outline",
									isLoading:
										c.model.isChangingBreakGlass && c.model.breakGlassAction === "rotate",
								},
								[Icon(h, "KeyIcon"), suffix === null ? "Issue token" : "Replace token"],
							).on("click", Msg.ClickedRotateToken()),
						),
				),
				RevealedToken(h, c),
			),
		],
	)
}

/** The page as one JSON document, with its read's loading and failure states. */
const JsonSection = (h: H, c: Ctx) =>
	SettingsSection(h, { id: "status-page-settings-json", title: "Page JSON", framed: false }, [
		Option.match(failureOf(c.queries.config), {
			onSome: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load the config",
					onRetry: Msg.ClickedRetry(),
					className: "py-12",
				}),
			onNone: () =>
				Option.isSome(configOf(c)) ? JsonTab(h, c) : Skeleton(h, { className: "h-48 w-full" }),
		}),
	])

const DeleteSection = (h: H, c: Ctx) =>
	DangerZone(h, { id: "status-page-settings-danger" }, [
		DangerRow(h, {
			title: "Delete status page",
			description: [
				"Takes the page offline and deletes its components and incidents. This cannot be undone.",
			],
			action: GatedControl(h, grantsModel(c), "status_pages:edit", (isDisabled) =>
				Button(h, { variant: "destructive", size: "sm", isDisabled }, ["Delete status page"]).on(
					"click",
					Msg.ClickedDeletePage(),
				),
			),
		}),
	])

/** Basic settings and Appearance share one form: a problem in the other still blocks the save. */
const saveContext = (c: Ctx, form: SettingsForm, section: Section): string | undefined => {
	if (hasSettingsIssues(form)) {
		const isHere =
			section === "appearance"
				? hasAppearanceIssues(form)
				: section === "basic" && hasPageFieldIssues(form)
		return isHere
			? "Fix the fields marked above."
			: `Fix the fields marked in ${hasPageFieldIssues(form) ? "Basic settings" : "Appearance"}.`
	}
	return c.model.isApplyingJson ? "Saving waits for the JSON apply to finish." : undefined
}

const sectionBody = (h: H, c: Ctx, page: V2StatusPage, form: SettingsForm, section: Section) => {
	switch (section) {
		case "basic":
			return [
				PageSection(h, c, page, form),
				CustomDomainSection(h, c, page),
				AccessSection(h, c, page, form),
				BehaviourSection(h, c, form),
			]
		case "monitors":
			return [MonitorsSection(h, c)]
		case "appearance":
			return [BrandingSection(h, c, form), AppearanceSection(h, c, form), LinksSection(h, c, form)]
		case "advanced":
			return [
				// Break-glass posts at the public address, which an internal page does not answer on.
				...(page.visibility === "internal" ? [] : [BreakGlassSection(h, c, page)]),
				JsonSection(h, c),
				DeleteSection(h, c),
			]
	}
}

/** The sections as the page's left rail, the same rail the app's Settings uses. */
const SettingsNav = (h: H, page: V2StatusPage, section: Section) =>
	NavShell(
		h,
		[
			{
				id: "settings",
				title: "Settings",
				items: Arr.map(SETTINGS_SECTIONS, (entry) => ({
					kind: "link" as const,
					id: entry,
					href: statusPageHref(page.id, "settings", entry),
					label: SECTION_LABEL[entry],
					icon: SECTION_ICON[entry],
				})),
			},
		],
		section,
		(tab: never) => absurd(tab),
		"Settings sections",
	)

/**
 * Settings below the page's header and tabs: the section menu, the section's form and, for the
 * sections that change how the page looks, the page itself, side by side, each scrolling on its
 * own so the menu and preview stay in place. The preview needs the room of `xl`.
 */
export const SettingsLayout = (
	h: H,
	c: Ctx,
	page: V2StatusPage,
	section: Section,
	content: View.Content<Msg>,
) => {
	const hasPreview = PREVIEWED_SECTIONS.includes(section)
	return h.div
		.class(
			cn(
				"grid min-h-0 flex-1 @2xl/page:grid-cols-[13rem_minmax(0,1fr)] @2xl/page:grid-rows-1",
				hasPreview && "xl:grid-cols-[13rem_minmax(0,1fr)_minmax(20rem,0.8fr)]",
			),
		)
		.children(
			h.div
				.class(
					"min-h-0 border-b px-3 pb-4 @2xl/page:overflow-y-auto @2xl/page:border-r @2xl/page:border-b-0",
				)
				.children(SettingsNav(h, page, section)),
			h.div.class("min-h-0 px-(--page-gutter) pb-6 @2xl/page:overflow-y-auto").children(content),
			hasPreview &&
				h.aside.class("hidden min-h-0 border-l xl:flex xl:flex-col").children(
					SettingsPagePreview(
						h,
						c,
						page,
						Option.getOrElse(settingsOf(c), () => settingsFormOf(page)),
					),
				),
		)
}

/** Basic settings' fields and Who can view as one bar: Save and Discard act on both. */
const BasicSaveBar = (h: H, c: Ctx, page: V2StatusPage, form: SettingsForm) =>
	SaveBar(h, {
		isDirty: true,
		isPending: c.model.isSavingSettings || c.model.accessAction !== null,
		context: saveContext(c, form, "basic") ?? accessSaveContext(c, page),
		onDiscard: Msg.ClickedDiscardBasic(),
		onSave: Msg.ClickedSaveBasic(),
		isSaveDisabled: hasSettingsIssues(form) || c.model.isApplyingJson || accessIssue(c, page) !== null,
	})

/**
 * One bar at a time: under Monitors a moved order or an open component's edits, and under Basic
 * settings a changed Who can view, take it over the page's settings; Basic settings with both
 * edited saves both.
 */
const SaveBars = (h: H, c: Ctx, page: V2StatusPage, form: SettingsForm, section: Section) => {
	if (section === "basic" && isAccessDirty(c) && isSettingsDirty(c)) return BasicSaveBar(h, c, page, form)
	const sectionBar =
		section === "monitors" ? MonitorsSaveBar(h, c) : section === "basic" ? AccessSaveBar(h, c, page) : []
	const context = saveContext(c, form, section)
	return sectionBar.length > 0
		? sectionBar
		: SaveBar(h, {
				isDirty: isSettingsDirty(c),
				isPending: c.model.isSavingSettings,
				...Option.match(Option.fromUndefinedOr(context), {
					onNone: () => undefined,
					onSome: (context) => ({ context }),
				}),
				onDiscard: Msg.ClickedDiscardSettings(),
				onSave: Msg.ClickedSaveSettings(),
				isSaveDisabled: hasSettingsIssues(form) || c.model.isApplyingJson,
			})
}

export const SettingsView = (h: H, c: Ctx, page: V2StatusPage, section: Section) => {
	const form = Option.getOrElse(settingsOf(c), () => settingsFormOf(page))
	return VStack(h, { className: "min-w-0 max-w-3xl" }).children(
		SettingsSections(h, [
			...(canManage(c) ? [] : [AdminOnlyNote(h, [denialReason("status_pages:edit")])]),
			...sectionBody(h, c, page, form, section),
		]),
		c.model.settingsFailure !== null &&
			Alert(h, { variant: "crit", size: "sm", className: "mt-6" }).children(
				Icon(h, "CircleXmarkIcon"),
				AlertTitle(h).children("Couldn't save the settings"),
				AlertDescription(h).children(failureMessage(c.model.settingsFailure)),
			),
		...SaveBars(h, c, page, form, section),
	)
}
