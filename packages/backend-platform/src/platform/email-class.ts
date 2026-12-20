import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import { DISPOSABLE_DOMAINS, FREE_MAIL_DOMAINS, FREE_MAIL_PROVIDERS } from "./free-mail-domains"

/** Whether an address is a company mailbox or someone's own inbox. */
export type EmailClass = "work" | "personal"

/** Whether `domain` or a parent of it is in `domains`; both lowercase. */
export const inDomains = (domains: ReadonlySet<string>, domain: string): boolean => {
	const labels = Str.split(".")(domain)
	return Arr.some(labels, (_, index) => domains.has(Arr.join(labels.slice(index), ".")))
}

/** A listed free-mail domain or its subdomain, or a provider under any country ending (`yahoo.com.br`). */
export const isFreeMail = (domain: string): boolean => {
	const [provider, ...rest] = Str.split(".")(domain)
	return (
		inDomains(FREE_MAIL_DOMAINS, domain) ||
		(FREE_MAIL_PROVIDERS.has(provider) && /^[a-z]{2,3}(?:\.[a-z]{2})?$/.test(Arr.join(rest, ".")))
	)
}

/** The lowercase domain after an address's last `@`; none without an `@` or with nothing after it. */
export const emailDomainOf = (address: string | null | undefined): string | undefined => {
	const email = address ?? ""
	const at = Str.lastIndexOf("@")(email)
	if (Option.isNone(at)) return undefined
	const domain = Str.toLowerCase(Str.trim(Str.slice(Num.increment(at.value))(email)))
	return domain.length > 0 ? domain : undefined
}

/**
 * `personal` for a free-mail, relay or throwaway inbox, `work` for every other domain.
 * A missing domain, or one without a dot, has no class: the caller leaves the value off.
 */
export const classifyEmailDomain = (domain: string | null | undefined): EmailClass | undefined => {
	const normalized = Str.toLowerCase(Str.trim(domain ?? ""))
	if (!Str.includes(".")(normalized)) return undefined
	return isFreeMail(normalized) || inDomains(DISPOSABLE_DOMAINS, normalized) ? "personal" : "work"
}
