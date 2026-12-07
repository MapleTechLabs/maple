import { String as Str } from "effect"

/**
 * Collapse repeated slashes and lowercase a request path for pre-router prefix checks,
 * matching `find-my-way`'s case-insensitive, slash-collapsed routing.
 */
export const normalizeRoutePath = (path: string): string => Str.toLowerCase(Str.replace(/\/{2,}/g, "/")(path))
