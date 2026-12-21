import type { NativePageEntry } from "../pages"
import * as ErrorIssue from "../../pages/error-issue"
import * as ErrorsHub from "../../pages/errors"

export const entries: ReadonlyArray<NativePageEntry> = [ErrorsHub.hubPage.native, ErrorIssue.page.native]
