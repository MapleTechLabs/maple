// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The configure dialog's fields, as `view-vercel-configure`: the token, the team list, what to forward. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { VercelDiscoverRequest, type VercelTeam } from "@maple/domain/http"
import { INTEGRATION_FEATURES, type IntegrationFeatureId } from "@maple/domain/integration-features"
import { countLabel } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Badge } from "@maple/views/kit/Display"
import * as Field from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Input } from "@maple/views/kit/Input"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import { GCP_LINK, SMALL } from "../../../../page/infra-integrations/gcp/integration/view-gcp-parts"
import { VERCEL_TOKENS_URL } from "../../../../page/infra-integrations/vercel/integration/vercel"
import { DIALOG_GROUP_TITLE_CLASS } from "../../../kit/ConfigureDialog"
import { VercelCardMessage as Msg, type VercelConfigure } from "./vercel-model"

type H = Html.H<Msg>
type Children = ReadonlyArray<View.Content<Msg> | string>

export { SMALL }
export const TITLE = DIALOG_GROUP_TITLE_CLASS

const decodeToken = Schema.decodeUnknownOption(VercelDiscoverRequest)

/** The token decodes: trimmed, 8 to 512 characters. */
export const isTokenValid = (value: string): boolean => Option.isSome(decodeToken({ token: value }))

/** A named link stays on one line; the icon never wraps away from the last word. */
export const ExternalLink = (h: H, href: string, text: string) =>
	h.a
		.attrs({
			href,
			target: "_blank",
			rel: "noreferrer",
			class: cn(GCP_LINK, text !== href && "whitespace-nowrap"),
		})
		.children(
			text,
			h.span
				.class("whitespace-nowrap")
				.children(
					"⁠",
					Icon(h, "ExternalLinkIcon", { size: 12, className: "ml-1 inline align-[-1px]" }),
				),
		)

/** One short line at the footer's start: why the action waits, or what closing leaves behind. */
export const FooterNote = (h: H, children: Children) =>
	h.p
		.class("font-prose text-xs/5 text-pretty text-muted-foreground sm:mr-auto sm:self-center")
		.children(...children)

export const Refusal = (h: H, title: string, error: string | null) =>
	error !== null &&
	Alert(h, { size: "sm", variant: "crit" }).children(
		Icon(h, "AlertWarningIcon", { size: 14 }),
		AlertTitle(h).children(title),
		AlertDescription(h, "[overflow-wrap:anywhere]").children(error),
	)

/** Vercel reports the team on Hobby, where it refuses drains. */
export const onHobby = (team: VercelTeam): boolean => team.plan === "hobby"

export const HobbyWarning = (h: H, team: VercelTeam) =>
	onHobby(team) &&
	Alert(h, { size: "sm", variant: "warn" }).children(
		Icon(h, "AlertWarningIcon", { size: 14 }),
		AlertTitle(h).children(`${team.name} is on Vercel's Hobby plan`),
		AlertDescription(h).children(
			"Vercel creates drains only on Pro and Enterprise teams, so connecting fails until you upgrade the team in Vercel.",
		),
	)

const TOKEN_IDS: Field.FieldIds = {
	control: "vercel-token",
	label: "vercel-token-label",
	error: "vercel-token-error",
}

/** The token field with how to make a good one. */
export const TokenFields = (h: H, configure: VercelConfigure) => {
	const trimmed = Str.trim(configure.token.value)
	const tooShort = trimmed.length > 0 && !isTokenValid(trimmed)
	const hasError = configure.error !== null
	const ids: Field.FieldIds =
		tooShort && !hasError ? { ...TOKEN_IDS, description: "vercel-token-description" } : TOKEN_IDS
	const state = Field.stateOf(configure.token, hasError || tooShort)
	const term = (text: string) => h.dt.class("text-foreground").children(text)
	const detail = (text: string) => h.dd.class("text-muted-foreground").children(text)
	return VStack(h, { gap: "4" }).children(
		Field.Field(h, { className: "items-stretch gap-2", state }).children(
			Field.FieldLabel(h, { ids, state }).children("Vercel access token"),
			// The plain input, as the Foldkit card draws it: labelled, not described.
			Input(h, { id: ids.control, type: "password", fieldState: state })
				.attrs({
					autocomplete: "off",
					spellcheck: "false",
					placeholder: "Paste a token",
					"aria-labelledby": ids.label,
					"aria-invalid": hasError ? "true" : undefined,
				})
				.value(configure.token.value)
				.on("input", ({ value }) => Msg.ChangedToken({ value }))
				.on("focus", Msg.FocusedToken())
				.on("blur", Msg.BlurredToken()),
			configure.error !== null
				? Field.FieldError(h, { ids, state, className: "text-xs/5 text-pretty" })
						.attr("role", "alert")
						.children(configure.error)
				: tooShort &&
						Field.FieldDescription(h, { ids, state }).children(
							"A Vercel token is between 8 and 512 characters.",
						),
		),
		VStack(h, { gap: "2", className: "rounded-lg border p-3" }).children(
			h.span
				.class(TITLE)
				.children("Create one in ", ExternalLink(h, VERCEL_TOKENS_URL, "Vercel account settings")),
			h.dl
				.class("grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs/5")
				.children(
					term("Scope"),
					detail("The team to monitor, not your whole account"),
					term("Expiration"),
					detail("Set one. Maple asks for a new token when it ends."),
					term("Plan"),
					detail("Drains need Vercel Pro or Enterprise"),
				),
		),
	)
}

/** The drain each feature creates on the team, named as Vercel lists it. */
const DRAIN_NAME = {
	logs: "Maple logs",
	traces: "Maple traces",
	aiGateway: "Maple AI Gateway",
	speedInsights: "Maple Speed Insights",
	webAnalytics: "Maple Web Analytics",
	auditLog: "Maple audit log",
} as const satisfies Record<IntegrationFeatureId<"vercel">, string>

export const SIGNALS = Arr.map(INTEGRATION_FEATURES.vercel, (spec) => ({
	spec,
	flag: `${spec.id}Enabled` as const,
	drain: DRAIN_NAME[spec.id],
}))

/** Vercel's drain pricing in three facts. */
export const CostNote = (h: H) => {
	const strong = (text: string) => Typography(h, { weight: "medium", tone: "foreground" }).children(text)
	return Alert(h, { size: "sm", variant: "info", role: "note" }).children(
		Icon(h, "CircleInfoIcon", { size: 14 }),
		AlertTitle(h).children("Vercel bills drains on its side"),
		AlertDescription(h).children(
			VStack(h, { as: "ul", gap: "0.5", className: "leading-5" }).children(
				h.li.children(strong("$0.50 per GB"), " of data sent"),
				h.li.children(strong("$0.05 per 1,000"), " AI Gateway requests"),
				h.li.children(
					"Pro and Enterprise plans only. ",
					ExternalLink(h, "https://vercel.com/docs/drains", "Pricing"),
				),
			),
		),
	)
}

/** A team row's name, its Hobby note and its slug. */
export const TeamLabel = (h: H, team: VercelTeam) => [
	h.span.class("min-w-0 flex-1 truncate text-sm font-medium").children(team.name),
	onHobby(team) && Typography(h, { size: "xs", tone: "muted" }).children("Hobby: no drains"),
	Typography(h, { size: "xs", tone: "muted", mono: true }).children(team.slug),
]

export const pickedLabel = (picked: number, total: number) =>
	`${picked} of ${countLabel(total, "project")} picked`

export const FrameworkBadge = (h: H, framework: string | null) =>
	framework !== null && Badge(h, { variant: "meta", size: "xs" }).children(framework)
