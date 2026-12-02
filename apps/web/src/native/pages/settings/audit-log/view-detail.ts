// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** An audit entry's full record, open under its row: who, what, where from, what changed and its details. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { auditActionLabel, auditMetadataValueLabel, auditResourceLabel } from "@maple/domain/audit-actions"
import type { AuditActorType } from "@maple/domain/http"
import {
	encodePublicId,
	PublicIdPrefixes,
	type V2AuditChanges,
	type V2AuditLogEntry,
} from "@maple/domain/http/v2"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { HStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, DateTime, Option, Record as Rec, Schema, String as Str } from "effect"
import { auditEntryHref } from "../../../../page/kit/audit-entry-link"
import { ACTOR_ICONS, OUTCOME_ICONS, SOURCE_ICONS } from "../../../../page/settings/audit-log/icons"
import { auditActorName, type AuditResourceLink } from "../../../../page/settings/kit/audit-log-resource"
import { AppRoute, hrefOf } from "../../../../route"
import { JsonBlock, prettyJson, RefusedBadge } from "../../../kit/AuditMarks"
import type { PersonOption } from "../../../queries/settings-audit"
import { AuditLogTabMessage as Msg, memberName } from "./model"

type H = Html.H<Msg>
type Content = View.Content<Msg, unknown>

export const SOURCE_LABELS = {
	dashboard: "Dashboard",
	api: "API",
	mcp: "MCP",
	chat_platform: "Chat",
	system: "System",
} as const

export const ACTOR_BADGES = {
	user: { label: "User", variant: "secondary" },
	api_key: { label: "API key", variant: "ok" },
	agent: { label: "Agent", variant: "info" },
	system: { label: "System", variant: "outline" },
} as const satisfies {
	readonly [Actor in AuditActorType]: { label: string; variant: "secondary" | "ok" | "info" | "outline" }
}

/** The refused outcome, as the rows and an entry's detail both show it. */
export const DeniedBadge = (h: H) => RefusedBadge(h, "Denied")

/** What kind of actor made an entry: its glyph and its name. */
export const ActorBadge = (h: H, actorType: AuditActorType) =>
	Badge(h, { variant: ACTOR_BADGES[actorType].variant, size: "sm", className: "shrink-0" }).children(
		Icon(h, ACTOR_ICONS[actorType]),
		ACTOR_BADGES[actorType].label,
	)

export const resourceHref = (link: AuditResourceLink): string => {
	switch (link.to) {
		case "/alerts/$ruleId":
			return `/alerts/rules/${encodeURIComponent(link.params.ruleId)}`
		case "/dashboards/$dashboardId":
			return `/dashboards/${encodeURIComponent(link.params.dashboardId)}`
		case "/errors/issues/$issueId":
			return `/errors/issues/${encodeURIComponent(link.params.issueId)}`
		case "/investigations/$id":
			return `/investigations/${encodeURIComponent(link.params.id)}`
		case "/anomalies/$incidentId":
			return `/anomalies/${encodeURIComponent(link.params.incidentId)}`
		case "/alerts/routing":
			return hrefOf(AppRoute.AlertsSection({ section: "routing", search: {} }))
		case "/cost":
			return hrefOf(AppRoute.Cost({ search: {} }))
		case "/integrations":
			return hrefOf(AppRoute.Integrations({ search: link.search }))
		case "/settings":
			return `/settings/${encodeURIComponent(link.search.tab)}`
	}
}

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

const isPlaceholder = (value: unknown): value is string =>
	typeof value === "string" && /^<[a-z]+>$/.test(value)
const formatScalar = (value: unknown): string =>
	typeof value === "string" ? value : Option.getOrElse(encodeJsonOption(value), () => "undefined")

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** Structured or long metadata renders as a block. */
const metadataBlock = (value: unknown): string | null => {
	if (typeof value === "string") {
		const trimmed = Str.trim(value)
		const parsed =
			Str.startsWith("{")(trimmed) || Str.startsWith("[")(trimmed)
				? Option.getOrNull(parseJson(trimmed))
				: null
		if (parsed !== null && typeof parsed === "object") return prettyJson(parsed)
		return value.length > 72 || Str.includes("\n")(value) ? value : null
	}
	if (value !== null && typeof value === "object") return prettyJson(value)
	return null
}

const ChangeValue = (h: H, value: unknown) => {
	if (isPlaceholder(value))
		return Typography(h, { tone: "subtle", className: "italic" }).children(Str.slice(1, -1)(value))
	if (value === undefined || value === null || value === "")
		return Typography(h, { tone: "subtle" }).children(EMPTY_VALUE)
	return h.span.class("wrap-anywhere").children(formatScalar(value))
}

/** An id with its actions (copy, and "Filter" when given) as one group that wraps together. */
const Identifier = (h: H, value: string, label: string, action?: Content) =>
	// On touch a button answers a 44px square around itself: the wider gap keeps the filter's
	// square off the copy glyph.
	HStack(h, {
		gap: "1",
		align: "center",
		inline: true,
		as: "span",
		className: "max-w-full pointer-coarse:gap-5",
	}).children(
		InlineCode(h, { variant: "plain", size: "2xs", tone: "foreground", className: "truncate" }).children(
			value,
		),
		// As tall as the line of text, so a value with actions keeps its label's baseline.
		CopyButton(h, { key: `${label}:${value}`, props: { value, label, size: "icon-2xs", iconSize: 12 } }),
		action,
	)

const ChangesTable = (h: H, changes: V2AuditChanges) =>
	Table(h, { size: "sm", className: "font-mono" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Field"]),
				TableHead(h, ["Before"], "w-1/2"),
				TableHead(h, ["After"], "w-1/2"),
			),
		),
		TableBody(h).children(
			Arr.map(changes.fields, (field) =>
				TableRow(h)
					.key(field)
					.children(
						TableCell(h, "text-muted-foreground align-top").children(field),
						TableCell(h, "align-top whitespace-normal").children(
							ChangeValue(h, changes.before[field]),
						),
						TableCell(h, "align-top whitespace-normal").children(
							ChangeValue(h, changes.after[field]),
						),
					),
			),
		),
	)

/** A labelled value that may wrap, starting on its label's line however tall its neighbour is. */
const Field = (h: H, label: string, children: ReadonlyArray<Content | string>) =>
	KeyValue(h, { wrap: true, label, valueClassName: "items-start" }, children)

/** Labels for the metadata keys the backend writes; anything else is its key, made readable. */
const METADATA_LABELS = {
	endpoint: "Endpoint",
	method: "Method",
	path: "Path",
	status: "HTTP status",
	body: "Request body",
	tool: "Tool ID",
	tool_title: "Tool",
	agent: "Maple agent",
	surface: "Called from",
	is_error: "Failed",
	params: "Parameters",
	sql: "SQL",
	context: "Ran from",
	start_time: "Window start",
	end_time: "Window end",
	row_count: "Rows returned",
	error: "Error",
	connector: "Chat connector",
	workspace_id: "Chat workspace",
	external_user_id: "Chat user ID",
	display_name: "Chat user",
	name: "Name",
	scopes: "Scopes",
	key: "Key",
	platform: "Platform",
} satisfies Readonly<Record<string, string>>

const isLabelledKey = (key: string): key is keyof typeof METADATA_LABELS =>
	Rec.has<string, string>(METADATA_LABELS, key)

const metadataLabel = (key: string): string =>
	isLabelledKey(key) ? METADATA_LABELS[key] : Str.capitalize(Str.replaceAll("_", " ")(key))

const MetadataList = (h: H, metadata: Readonly<Record<string, unknown>>) =>
	KeyValueList(h, { layout: "grid" }).children(
		Arr.map(Rec.keys(metadata), (key) => {
			const raw = metadata[key]
			const named = typeof raw === "string" ? auditMetadataValueLabel(key, raw) : null
			if (named !== null) return Field(h, metadataLabel(key), [h.span.children(named)])
			const block = metadataBlock(raw)
			return Field(h, metadataLabel(key), [
				block !== null
					? JsonBlock(h, block)
					: Typography(h, { size: "2xs", mono: true, className: "wrap-anywhere" }).children(
							ChangeValue(h, raw),
						),
			])
		}),
	)

/** The filter glyph beside a value: lists every entry with that value instead. */
const Pivot = (h: H, key: string, value: string, what: string) =>
	IconButton(h, { label: `Show every entry with this ${what}`, size: "icon-2xs" }, [
		Icon(h, "FilterIcon"),
	]).on("click", Msg.ClickedPivot({ key, value }))

const regionNames = new Intl.DisplayNames(["en"], { type: "region" })

/** `DE` -> "🇩🇪 Germany (DE)"; an unknown code reads as itself. */
const countryText = (code: string): string => {
	const upper = Str.toUpperCase(code)
	if (!/^[A-Z]{2}$/.test(upper)) return code
	const flag = String.fromCodePoint(
		...Arr.map(
			Str.split("")(upper),
			(char) => 0x1f1e6 + Option.getOrElse(Str.charCodeAt(0)(char), () => 65) - 65,
		),
	)
	const name = regionNames.of(upper)
	return name === undefined || name === upper ? `${flag} ${upper}` : `${flag} ${name} (${upper})`
}

/** The audit log ending at one entry, with that entry open. */
export const entryHref = (entry: V2AuditLogEntry): string =>
	auditEntryHref(
		DateTime.toEpochMillis(DateTime.makeUnsafe(entry.occurred_at)),
		encodePublicId(PublicIdPrefixes.auditLogEntry, entry.id),
		entry.occurred_at,
	)

const DETAIL_GRID =
	"@2xl:grid-cols-[minmax(6rem,max-content)_minmax(0,1fr)_minmax(6rem,max-content)_minmax(0,1fr)] @2xl:gap-x-6"

const ValueRow = (h: H, children: ReadonlyArray<Content | false | null>) =>
	HStack(h, { gap: "1.5", align: "center", wrap: true, shrink: true, as: "span" }).children(...children)

// Every entry has a surface, so the section shows even when Maple itself acted and nothing else is known.
const OriginSection = (h: H, entry: V2AuditLogEntry) =>
	h.section.class("space-y-1.5").children(
		Eyebrow(h, { variant: "mono", as: "h4", icon: "GlobeIcon" }, ["Origin"]),
		KeyValueList(h, { layout: "grid", className: DETAIL_GRID }).children(
			Field(h, "Surface", [
				ValueRow(h, [
					Icon(h, SOURCE_ICONS[entry.source], {
						size: 13,
						className: "text-muted-foreground shrink-0",
					}),
					h.span.children(SOURCE_LABELS[entry.source]),
				]),
			]),
			entry.origin_ip !== null &&
				Field(h, "IP address", [Identifier(h, entry.origin_ip, "IP address")]),
			entry.origin_country !== null &&
				Field(h, "Country", [h.span.children(countryText(entry.origin_country))]),
			entry.request_id !== null &&
				Field(h, "Request", [
					Identifier(
						h,
						entry.request_id,
						"Request id",
						Pivot(h, "requestId", entry.request_id, "request"),
					),
				]),
		),
	)

export const AuditDetail = (
	h: H,
	entry: V2AuditLogEntry,
	members: ReadonlyArray<PersonOption>,
	timeZone: string,
	nowMs: number,
) => {
	const full = (value: string) =>
		Timestamp(h, { value, timeZone, nowMs, withYear: true, className: "tabular-nums" })
	const actionText = auditActionLabel(entry.action)
	const changes = entry.changes
	const metadata = entry.metadata
	const actorName =
		auditActorName(entry.actor_name, entry.actor_type) ?? memberName(members, entry.actor_id)
	const affectedName = memberName(members, entry.affected_user)
	return h.div
		.class("border-border-subtle space-y-4 border-t px-4 py-3 @md:pl-11")
		.children(
			KeyValueList(h, { layout: "grid", className: DETAIL_GRID }).children(
				Field(h, "Occurred", [full(entry.occurred_at)]),
				Field(h, "Recorded", [full(entry.recorded_at)]),
				Field(h, "Actor", [
					ValueRow(h, [
						ActorBadge(h, entry.actor_type),
						actorName !== null && h.span.children(actorName),
						entry.actor_id !== null &&
							Identifier(
								h,
								entry.actor_id,
								"Actor id",
								Pivot(h, "actorId", entry.actor_id, "actor"),
							),
					]),
				]),
				Field(h, "Action", [
					ValueRow(h, [
						actionText !== null && h.span.children(actionText),
						HStack(h, { gap: "1", align: "center", inline: true, as: "span" }).children(
							InlineCode(h, { variant: "plain", size: "2xs", tone: "foreground" }).children(
								entry.action,
							),
							actionText !== null && Pivot(h, "action", entry.action, "action"),
						),
					]),
				]),
				Field(h, "Resource", [
					entry.resource_type === null && entry.resource_id === null
						? Typography(h, { tone: "subtle" }).children(EMPTY_VALUE)
						: ValueRow(h, [
								entry.resource_type !== null &&
									h.span.children(
										auditResourceLabel(entry.resource_type) ?? entry.resource_type,
									),
								entry.resource_id !== null &&
									Identifier(
										h,
										entry.resource_id,
										"Resource id",
										Pivot(h, "resourceId", entry.resource_id, "resource"),
									),
							]),
				]),
				Field(h, "Outcome", [
					ValueRow(h, [
						entry.outcome === "denied"
							? DeniedBadge(h)
							: Badge(h, { variant: "ok", size: "sm" }).children(
									Icon(h, OUTCOME_ICONS.allowed),
									"Allowed",
								),
						entry.denial_reason !== null &&
							Typography(h, { tone: "muted" }).children(entry.denial_reason),
					]),
				]),
				entry.affected_user !== null &&
					Field(h, "Affected user", [
						ValueRow(h, [
							affectedName !== null && h.span.children(affectedName),
							Identifier(
								h,
								entry.affected_user,
								"Affected user id",
								Pivot(h, "affectedUserId", entry.affected_user, "affected user"),
							),
						]),
					]),
				Field(h, "Entry", [
					ValueRow(h, [
						Identifier(h, encodePublicId(PublicIdPrefixes.auditLogEntry, entry.id), "Entry id"),
						TextLink(h, { href: entryHref(entry), tone: "muted" }).children(
							Icon(h, "LinkIcon", { size: 12 }),
							Typography(h, { size: "2xs" }).children("Link to entry"),
						),
					]),
				]),
			),
			OriginSection(h, entry),
			changes !== null &&
				changes.fields.length > 0 &&
				h.section
					.class("space-y-1.5")
					.children(
						Eyebrow(h, { variant: "mono", as: "h4", icon: "PencilIcon" }, ["Changes"]),
						ChangesTable(h, changes),
					),
			metadata !== null &&
				Rec.keys(metadata).length > 0 &&
				h.section
					.class("space-y-1.5")
					.children(
						Eyebrow(h, { variant: "mono", as: "h4", icon: "CircleInfoIcon" }, ["Details"]),
						MetadataList(h, metadata),
					),
		)
}
