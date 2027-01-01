/**
 * Message RENDERING for the chat-style providers, plus the alert rule
 * deep-link and the template resolver.
 *
 * Transport — which provider gets which request, how it is sent, how failures
 * are classified — lives in `./delivery`. This module is pure: everything here
 * is a value in, a value out, which is what makes the Discord/Telegram
 * output assertable without any HTTP stub.
 */
import { DateTime, Number as Num, Option, pipe, Array as Arr, String as Str } from "effect"
import { replaceWith } from "@maple/strings"
import type { AlertDestinationType, AlertEventType } from "@maple/domain/http"
import type { AlertCard } from "./delivery/alert-card"
import type { DispatchContext } from "./delivery/context"
import { isResolutionNote } from "./delivery/resolution-notes"
import {
	comparatorBreachPhrase,
	discordEmbedColor,
	displayGroup,
	groupFieldOf,
	eventTypeEmoji,
	formatComparator,
	formatAlertHeadline,
	formatEventTypeLabel,
	formatObservedSummary,
	formatSeverityLabel,
	formatSignalLabel,
	formatSignalMetric,
	formatThresholdSummary,
	formatRuleWindow,
	isUnmeasuredNotice,
	signalDisplayOf,
	truncate,
	uptimeSummaryLine,
	anomalySummaryLine,
	hasSignalHeadline,
	type TemplateRenderContext,
} from "./alert-formatting"
import {
	DEFAULT_BODY_TEMPLATE,
	DEFAULT_FACTS_TEMPLATE,
	DEFAULT_TITLE_TEMPLATE,
} from "./alert-templating/defaultTemplates"
import {
	hasCustomTemplate,
	renderTemplate,
	resolveTemplate,
	type TemplateContext,
} from "./alert-templating/renderer"

/**
 * The alert rule's page: the webhook's `chatUrl` and the template's `links.chat`. A `test`
 * notification's rule id is made up, so it opens the alerts list instead.
 */
export const buildAlertRuleUrl = (
	baseUrl: string,
	context: { readonly ruleId: string; readonly eventType: AlertEventType },
): string =>
	context.eventType === "test"
		? `${baseUrl}/alerts`
		: `${baseUrl}/alerts/${encodeURIComponent(context.ruleId)}`

/**
 * One human-readable sentence describing what happened — the message lead
 * (title as subject line, then a short clear sentence, with details relegated
 * to fields/footer).
 */
type SummaryLineContext = Pick<
	DispatchContext,
	| "eventType"
	| "signalType"
	| "signalDisplay"
	| "comparator"
	| "threshold"
	| "thresholdUpper"
	| "value"
	| "windowMinutes"
	| "detail"
>

/**
 * Parameterized over `em` (the provider's emphasis marker) rather than
 * duplicated per provider: the three-branch wording is the part that would
 * drift, and emphasis is the only thing the providers disagree on here.
 * Telegram passes the identity — it escapes the finished line and puts its bold
 * in the title, because `comparatorBreachPhrase` embeds `<`/`>` comparators
 * that HTML mode would otherwise read as tags.
 */
export const buildSummaryLine = (context: SummaryLineContext, em: (value: string) => string): string => {
	if (context.signalType === "uptime") return em(uptimeSummaryLine(context))
	if (context.signalType === "anomaly") return em(anomalySummaryLine(context))
	if (isUnmeasuredNotice(context)) return em(context.detail)
	// An SLO's check names both windows and the tier, which one value and window cannot.
	if (context.signalType === "slo_burn_rate" && context.detail != null && context.eventType !== "test")
		return em(context.detail)
	// A detection's check already says how many events arrived and over which window, and a
	// budget's what was spent or forecast, of how much, and in which period.
	if (
		(context.signalType === "audit" ||
			context.signalType === "cost_budget" ||
			context.signalType === "smart_alert") &&
		context.detail != null &&
		context.eventType !== "test"
	)
		return em(context.detail)
	const signal = formatSignalLabel(context)
	const observed = formatSignalMetric(context.value, signalDisplayOf(context))
	const window = formatRuleWindow(context)
	if (context.eventType === "test") {
		return `This is a test notification. Live alerts fire when ${em(signal)} is ${comparatorBreachPhrase(context)} over a ${window} window.`
	}
	if (context.eventType === "resolve") {
		if (isResolutionNote(context.detail)) return em(context.detail)
		const now = context.value != null ? ` — now ${em(observed)}` : ""
		return `${em(signal)} is back within its threshold (${formatThresholdSummary(context)})${now}.`
	}
	// A breach without a value is a rule that alerts when its window has no data.
	if (context.value == null) {
		return `${em(signal)} has no data over the last ${window} (alert threshold ${formatThresholdSummary(context)}).`
	}
	return `${em(signal)} is ${em(observed)} — ${comparatorBreachPhrase(context)}, measured over the last ${window}.`
}

/**
 * Discord has no context block, so the sparkline rides in the footer — the one
 * line that is small enough not to compete with the numbers above it. Shared by
 * both embed builders: they had drifted apart once already.
 */
/** Discord renders `embed.image` full width under the fields. */
const discordImage = (context: Pick<DispatchContext, "chartUrl">) =>
	context.chartUrl ? { image: { url: context.chartUrl } } : {}

/** The sender line under an alert: Maple's leaf for Maple, the product's own name otherwise. */
export const alertsSignatureOf = (productName: string): string =>
	productName === "Maple" ? "\u{1F341} Maple Alerts" : `${productName} Alerts`

const discordFooterText = (context: Pick<DispatchContext, "sparkline">, productName: string): string =>
	context.sparkline
		? `${alertsSignatureOf(productName)}  ·  ${context.sparkline}`
		: alertsSignatureOf(productName)

/** The links that fit in `max` characters: cutting one short would break it. */
const linksWithin = (max: number, links: AlertCard["links"]): string =>
	Arr.reduce(links, "", (text, link) => {
		const next = `${text === "" ? "" : `${text} · `}[${link.label}](${link.url})`
		return next.length > max ? text : next
	})

/** A sender-worded card in a webhook's embed: no buttons there, so its links are text. */
const buildDiscordCardEmbeds = (
	card: AlertCard,
	context: DispatchContext,
	linkUrl: string,
	productName: string,
) => [
	{
		title: truncate(card.title, 256),
		url: linkUrl,
		color: discordEmbedColor(context.eventType, context.severity),
		description: truncate(card.summary, 4096),
		fields: [
			...Arr.map(card.fields, (field) => ({
				name: field.label,
				value: truncate(field.value, 1024),
				inline: field.wide !== true,
			})),
			{
				name: "Links",
				value: linksWithin(1024, [{ label: `Open in ${productName}`, url: linkUrl }, ...card.links]),
				inline: false,
			},
		],
		...discordImage({ chartUrl: card.imageUrl }),
		footer: { text: discordFooterText(context, productName) },
		timestamp: DateTime.formatIso(DateTime.makeUnsafe(card.atMs)),
	},
]

export const buildDiscordEmbeds = (context: DispatchContext, linkUrl: string, productName = "Maple") =>
	context.card == null
		? buildDiscordFactEmbeds(context, linkUrl, productName)
		: buildDiscordCardEmbeds(context.card, context, linkUrl, productName)

const buildDiscordFactEmbeds = (context: DispatchContext, linkUrl: string, productName: string) => [
	{
		title: `${eventTypeEmoji(context.eventType)} ${formatAlertHeadline(context)}`,
		url: linkUrl,
		color: discordEmbedColor(context.eventType, context.severity),
		fields: [
			{ name: "Severity", value: context.severity, inline: true },
			{ name: "Signal", value: formatSignalLabel(context), inline: true },
			...(context.groupInTitle === true
				? []
				: [{ name: "Group", value: displayGroup(context) ?? "all", inline: true }]),
			{ name: "Observed", value: formatObservedSummary(context), inline: true },
			{ name: "Window", value: formatRuleWindow(context), inline: true },
			{
				name: "Links",
				value: `[Open in ${productName}](${linkUrl})`,
				inline: false,
			},
		],
		...discordImage(context),
		footer: { text: discordFooterText(context, productName) },
	},
]

/**
 * Telegram's `parse_mode: "HTML"` accepts only a small tag set (`b`, `i`,
 * `code`, `pre`, `a`, `s`, `u`, `tg-spoiler`) and rejects the whole message
 * with 400 `can't parse entities` if anything else looks like a tag. So every
 * dynamic value is escaped and the markup is added afterwards — note that this
 * is not merely an injection concern: `comparatorBreachPhrase` legitimately
 * produces `> 5%`, which is a parse failure unescaped.
 */
const escapeTelegramHtml = (value: string): string =>
	Str.replace(/>/g, "&gt;")(Str.replace(/</g, "&lt;")(Str.replace(/&/g, "&amp;")(value)))

/** Telegram's hard cap on `sendMessage.text`. */
const TELEGRAM_TEXT_LIMIT = 4096
const TELEGRAM_TITLE_LIMIT = 512
const TELEGRAM_DETAIL_LIMIT = 512
const TELEGRAM_FOOTER_LIMIT = 512

const TELEGRAM_OPEN_TAG_RE = /^<([a-z][a-z0-9-]*)(?:\s[^>]*)?>/i
const TELEGRAM_CLOSE_TAG_RE = /^<\/([a-z][a-z0-9-]*)>/i
const TELEGRAM_ENTITY_RE = /^&(?:#[0-9]+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/

const isHighSurrogate = Num.between({ minimum: 0xd800, maximum: 0xdbff })
const isLowSurrogate = Num.between({ minimum: 0xdc00, maximum: 0xdfff })

/**
 * HTML-aware safety cap for Telegram's `parse_mode: "HTML"`.
 * Never slices inside an HTML tag (`<...>`) or entity (`&...;`), never splits a
 * UTF-16 surrogate pair, drops any trailing empty open tags at the cut boundary,
 * and closes remaining open tags in LIFO order within `maxLength`.
 */
export const truncateTelegramHtml = (html: string, maxLength: number): string => {
	if (html.length <= maxLength) return html
	if (maxLength <= 0) return ""

	const emitted: Array<{ readonly text: string; readonly isOpenTag: boolean }> = []
	const openTags: Array<string> = []
	let outLen = 0
	let closingLen = 0
	let index = 0

	while (index < html.length) {
		const ch = html[index]
		let token: string
		let openTagName: string | null = null
		let closeTagName: string | null = null

		if (ch === "<") {
			const tail = Str.slice(index)(html)
			const closeMatch = TELEGRAM_CLOSE_TAG_RE.exec(tail)
			if (closeMatch !== null) {
				token = closeMatch[0]
				closeTagName = Str.toLowerCase(closeMatch[1] ?? "")
			} else {
				const openMatch = TELEGRAM_OPEN_TAG_RE.exec(tail)
				if (openMatch !== null) {
					token = openMatch[0]
					openTagName = Str.toLowerCase(openMatch[1] ?? "")
				} else {
					token = ch
				}
			}
		} else if (ch === "&") {
			const entityMatch = TELEGRAM_ENTITY_RE.exec(Str.slice(index)(html))
			token = entityMatch !== null ? entityMatch[0] : ch
		} else {
			const code = Str.charCodeAt(index)(html)
			const nextIndex = Num.increment(index)
			const nextCode = Str.charCodeAt(nextIndex)(html)
			token =
				Option.isSome(code) &&
				isHighSurrogate(code.value) &&
				Option.isSome(nextCode) &&
				isLowSurrogate(nextCode.value)
					? Str.slice(index, Num.sum(index, 2))(html)
					: Str.slice(index, nextIndex)(html)
		}

		const topOpen = openTags.length > 0 ? openTags[Num.decrement(openTags.length)] : undefined
		const matchesTop = closeTagName !== null && topOpen === closeTagName
		const nextClosingLen =
			openTagName !== null
				? Num.sum(closingLen, Num.sum(openTagName.length, 3))
				: matchesTop && closeTagName !== null
					? Num.subtract(closingLen, Num.sum(closeTagName.length, 3))
					: closingLen

		if (Num.sum(Num.sum(outLen, token.length), Num.sum(1, nextClosingLen)) > maxLength) {
			break
		}

		emitted.push({ text: token, isOpenTag: openTagName !== null })
		outLen = Num.sum(outLen, token.length)
		if (openTagName !== null) {
			openTags.push(openTagName)
			closingLen = nextClosingLen
		} else if (matchesTop) {
			openTags.pop()
			closingLen = nextClosingLen
		}
		index = Num.sum(index, token.length)
	}

	// Avoid leaving an empty open tag right before the ellipsis (e.g. `<b>…</b>` or `<a href="...">…</a>`).
	while (emitted.length > 0 && emitted[Num.decrement(emitted.length)]?.isOpenTag === true) {
		const popped = emitted.pop()
		const poppedTag = openTags.pop()
		if (popped !== undefined) outLen = Num.subtract(outLen, popped.text.length)
		if (poppedTag !== undefined) closingLen = Num.subtract(closingLen, Num.sum(poppedTag.length, 3))
	}

	const closingSuffix = Arr.join(
		Arr.map(Arr.reverse(openTags), (tag) => `</${tag}>`),
		"",
	)
	const prefix = Arr.join(
		Arr.map(emitted, (entry) => entry.text),
		"",
	)
	return Num.sum(outLen, Num.sum(1, closingLen)) <= maxLength ? `${prefix}…${closingSuffix}` : closingSuffix
}

/**
 * Truncates a raw (un-escaped) string BEFORE HTML escaping/wrapping so the rendered
 * Telegram HTML fits within `budget` without cutting mid-tag or mid-entity.
 */
const fitRawToTelegramHtmlBudget = (
	raw: string,
	render: (value: string) => string,
	budget: number,
): string => {
	if (budget <= 0) return ""
	const full = render(raw)
	if (full.length <= budget) return full
	let lo = 0
	let hi = raw.length
	while (lo < hi) {
		const mid = Math.ceil(Num.divideUnsafe(Num.sum(lo, hi), 2))
		const candidate = render(truncate(raw, mid))
		if (candidate.length <= budget) {
			lo = mid
		} else {
			hi = Num.decrement(mid)
		}
	}
	const fitted = render(truncate(raw, lo))
	return fitted.length <= budget ? fitted : truncateTelegramHtml(fitted, budget)
}

const telegramFooter = (
	context: Pick<DispatchContext, "sentAtMs" | "incidentId" | "sparkline">,
	productName: string,
): string => {
	const parts = [escapeTelegramHtml(alertsSignatureOf(productName))]
	if (context.sparkline) parts.push(`<code>${escapeTelegramHtml(context.sparkline)}</code>`)
	if (context.incidentId) parts.push(`Incident <code>${escapeTelegramHtml(context.incidentId)}</code>`)
	if (context.sentAtMs != null) parts.push(DateTime.formatIso(DateTime.makeUnsafe(context.sentAtMs)))
	return truncateTelegramHtml(Arr.join(parts, "  \u{00B7}  "), TELEGRAM_FOOTER_LIMIT)
}

const telegramDetailLine = (
	context: Pick<
		DispatchContext,
		"severity" | "groupKey" | "groupLabel" | "groupInTitle" | "signalType" | "windowMinutes"
	>,
): string => {
	const group = groupFieldOf(context)
	const parts = [
		`<b>Severity</b> ${escapeTelegramHtml(formatSeverityLabel(context.severity))}`,
		`<b>Window</b> ${escapeTelegramHtml(formatRuleWindow(context))}`,
	]
	if (group != null) {
		const baseLen = Arr.join(parts, "  \u{00B7}  ").length
		const groupBudget = Num.ReducerMax.combine(
			0,
			Num.subtract(TELEGRAM_DETAIL_LIMIT, Num.sum(baseLen, 5)),
		)
		const renderedGroup = fitRawToTelegramHtmlBudget(
			group,
			(value) => `<b>Group</b> <code>${escapeTelegramHtml(value)}</code>`,
			groupBudget,
		)
		if (renderedGroup.length > 0) parts.push(renderedGroup)
	}
	return truncateTelegramHtml(Arr.join(parts, "  \u{00B7}  "), TELEGRAM_DETAIL_LIMIT)
}

const telegramBody = (title: string, lines: ReadonlyArray<string>): string =>
	truncateTelegramHtml(Arr.join([title, "", ...lines], "\n"), TELEGRAM_TEXT_LIMIT)

/** No link arguments: Telegram carries both links in the inline keyboard. */
export const buildTelegramText = (context: DispatchContext, productName = "Maple"): string => {
	const emoji = eventTypeEmoji(context.eventType)
	const title = hasSignalHeadline(context.signalType)
		? fitRawToTelegramHtmlBudget(
				formatAlertHeadline(context),
				(headline) => `${emoji} <b>${escapeTelegramHtml(headline)}</b>`,
				TELEGRAM_TITLE_LIMIT,
			)
		: fitRawToTelegramHtmlBudget(
				context.ruleName,
				(ruleName) =>
					`${emoji} <b>${escapeTelegramHtml(ruleName)}</b>: ${escapeTelegramHtml(formatEventTypeLabel(context.eventType))}`,
				TELEGRAM_TITLE_LIMIT,
			)
	const detail = telegramDetailLine(context)
	const footer = telegramFooter(context, productName)
	// Reserve room for title, detail, footer, and the 5 joining newlines (`title\n\nsummary\n\ndetail\nfooter`).
	const reserved = Num.sum(Num.sum(title.length, detail.length), Num.sum(footer.length, 5))
	const summaryBudget = Num.ReducerMax.combine(0, Num.subtract(TELEGRAM_TEXT_LIMIT, reserved))
	const summary = fitRawToTelegramHtmlBudget(
		buildSummaryLine(context, (value) => value),
		escapeTelegramHtml,
		summaryBudget,
	)
	return telegramBody(title, [summary, "", detail, footer])
}

/**
 * Minimal Markdown -> Telegram HTML transform for user-authored templates:
 * `**b**` -> `<b>b</b>`, `[t](url)` -> `<a href="url">t</a>`.
 *
 * Escaped BEFORE the rewrites, so only the tags this function builds itself
 * reach Telegram. Link targets are
 * restricted to http/https: Telegram also resolves `tg://` URLs, which would
 * let a template author aim a button at an arbitrary in-app action.
 */
const markdownToTelegramHtml = (markdown: string): string =>
	pipe(
		escapeTelegramHtml(markdown),
		Str.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>"),
		replaceWith(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, text = "", url = "") =>
			/^https?:\/\//i.test(url) ? `<a href="${Str.replaceAll('"', "%22")(url)}">${text}</a>` : match,
		),
	)

export const buildTelegramTextFromTemplate = (
	title: string,
	body: string,
	context: Pick<DispatchContext, "sentAtMs" | "incidentId" | "sparkline">,
	productName = "Maple",
): string => {
	const renderedTitle = fitRawToTelegramHtmlBudget(
		title,
		(value) => `<b>${escapeTelegramHtml(value)}</b>`,
		TELEGRAM_TITLE_LIMIT,
	)
	const footer = telegramFooter(context, productName)
	// Reserve room for title, footer, and the 4 joining newlines (`title\n\nbody\n\nfooter`).
	const reserved = Num.sum(Num.sum(renderedTitle.length, footer.length), 4)
	const bodyBudget = Num.ReducerMax.combine(0, Num.subtract(TELEGRAM_TEXT_LIMIT, reserved))
	const renderedBody = fitRawToTelegramHtmlBudget(body, markdownToTelegramHtml, bodyBudget)
	return telegramBody(renderedTitle, [renderedBody, "", footer])
}

/**
 * The subset of {@link DispatchContext} the templating layer reads. Narrowed so
 * it can be exercised in tests without constructing a destination row / secret
 * config (which a full `DispatchContext` requires). The full context satisfies it.
 */
/**
 * Build the flat `{{ variable }}` context for templated notifications. Every
 * value is a pre-formatted string, reusing the same helpers the hardcoded
 * formatters use, so templated and default output stay consistent.
 */
export const buildTemplateContext = (
	context: TemplateRenderContext,
	linkUrl: string,
	chatUrl: string,
): TemplateContext => {
	const display = signalDisplayOf(context)
	return {
		"rule.name": context.ruleName,
		"rule.id": context.ruleId,
		"event.type": context.eventType,
		"event.label": formatEventTypeLabel(context.eventType),
		"event.emoji": eventTypeEmoji(context.eventType),
		severity: context.severity,
		// Stays the raw query-kind enum for template back-compat; `signal.label`
		// is the human-readable name of what the rule measures.
		signal: context.signalType,
		"signal.label": display.label,
		"comparator.label": formatComparator(context.comparator),
		threshold: formatSignalMetric(context.threshold, display),
		thresholdUpper:
			context.thresholdUpper != null ? formatSignalMetric(context.thresholdUpper, display) : "",
		value: formatSignalMetric(context.value, display),
		observed: formatSignalMetric(context.value, display),
		"observed.summary": formatObservedSummary(context),
		sampleCount: context.sampleCount != null ? String(context.sampleCount) : "",
		group: displayGroup(context) ?? "all",
		window: formatRuleWindow(context),
		incidentId: context.incidentId ?? "",
		incidentStatus: context.incidentStatus,
		dedupeKey: context.dedupeKey,
		"links.app": linkUrl,
		linkUrl,
		"links.chat": chatUrl,
		chatUrl,
		sentAt: context.sentAtMs != null ? DateTime.formatIso(DateTime.makeUnsafe(context.sentAtMs)) : "",
	}
}

/** The body of a template that sets only a title. The default template states a breach, so it needs one. */
const renderDefaultBody = (
	context: TemplateRenderContext,
	templateCtx: ReturnType<typeof buildTemplateContext>,
): string => {
	if (context.eventType !== "resolve" && context.eventType !== "test" && context.value != null)
		return renderTemplate(DEFAULT_BODY_TEMPLATE, templateCtx).text
	const lead = buildSummaryLine(context, (value) => `*${value}*`)
	return `${lead}\n${renderTemplate(DEFAULT_FACTS_TEMPLATE, templateCtx).text}`
}

const renderResolved = Option.liftThrowable(
	(
		resolved: ReturnType<typeof resolveTemplate>,
		context: TemplateRenderContext,
		linkUrl: string,
		chatUrl: string,
	): { title: string; body: string } => {
		const templateCtx = buildTemplateContext(context, linkUrl, chatUrl)
		const title =
			Str.trim(renderTemplate(resolved.title ?? DEFAULT_TITLE_TEMPLATE, templateCtx).text) ||
			context.ruleName
		const body =
			resolved.body == null
				? renderDefaultBody(context, templateCtx)
				: renderTemplate(resolved.body, templateCtx).text
		return { title, body }
	},
)

/**
 * Resolve + render the effective title/body for a destination. Returns `null`
 * when the rule has no custom template (caller falls back to the hardcoded
 * formatter) or when rendering fails for any reason — templating must never
 * block delivery.
 */
export const renderTitleBody = (
	context: TemplateRenderContext,
	destinationType: AlertDestinationType,
	linkUrl: string,
	chatUrl: string,
): { title: string; body: string } | null => {
	const resolved = resolveTemplate(context.template, destinationType)
	if (!hasCustomTemplate(resolved)) return null
	return Option.getOrNull(renderResolved(resolved, context, linkUrl, chatUrl))
}

export const buildDiscordEmbedsFromTemplate = (
	title: string,
	body: string,
	context: Pick<DispatchContext, "eventType" | "severity" | "sparkline" | "chartUrl">,
	linkUrl: string,
	productName = "Maple",
) => [
	{
		title: truncate(title, 256),
		url: linkUrl,
		color: discordEmbedColor(context.eventType, context.severity),
		description: truncate(body, 4096),
		fields: [
			{
				name: "Links",
				value: `[Open in ${productName}](${linkUrl})`,
				inline: false,
			},
		],
		...discordImage(context),
		footer: { text: discordFooterText(context, productName) },
	},
]

/**
 * Re-exported for the many call sites that still import the dispatch value
 * types from here. They now live in `./delivery/context`; the collapse onto one
 * canonical notification value is a later stage.
 */
export type { DispatchContext } from "./delivery/context"
