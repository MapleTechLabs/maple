// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Shared location-hash helpers for local-ui native pages. */
import { withParams } from "../../lib/page-contract"
import { queryOf } from "../../route"
import { Navigate } from "../requests"
import type { NativePageProps } from "../context"

export const searchParamsOf = (props: NativePageProps) => queryOf(props.context.location)

export const hashSearchOf = (props: NativePageProps): string => searchParamsOf(props).get("q") ?? ""

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const replaceHash = (hash: string) => Navigate.make({ hash, isReplace: true })
