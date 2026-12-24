import { Option, Predicate } from "effect"

const parseUrl = Option.liftThrowable((url: string | URL, base?: string | URL) => new URL(url, base))

export interface UrlParseSupport {
	canParse?: typeof URL.canParse
}

/** Chrome 107 to 119 and Safari 16.4, both in the build's target, have no `URL.canParse`. */
export const installUrlCanParse = (target: UrlParseSupport) => {
	if (Predicate.isFunction(target.canParse)) return
	target.canParse = (url, base) => Option.isSome(parseUrl(url, base))
}

installUrlCanParse(URL)
