# @maple/browser-session

## 0.1.3

### Patch Changes

- 4f5589f: Apply the existing length limits to bigint values sent by JavaScript callers. Identity traits keep up to 256 decimal characters and event properties keep up to 1,024.

## 0.1.2

### Patch Changes

- c50dd39: Stopping the Effect SDK client session no longer drops events emitted while the final flush is in flight; they queue for the next session's sink, as in the browser SDK.
- c50dd39: A session that rotates while the tab is hidden (for example on a background span after the idle timeout) now starts paused: it posts an `ended` row and stops capture at the idle timeout instead of posting `active` and arming a heartbeat that never gets an `ended` row. When that paused run stops (tab close, idle timeout or another rotation), it posts one more `ended` row if its trace ids or counts changed since, so traces from later background spans stay linked to the session.
- b45c0d8: A rotated session's event sink hands rows it has not sent (held back by ingest's backoff, or answered with a retry after the rotation) to the next session's sink instead of dropping them. The offline queue closes its database only after an in-flight resend settles, so batches it sent are deleted rather than sent again, and refuses stashes and resends once stopped.

## 0.1.1

### Patch Changes

- 817980c: Session replay and session events stop sending to an endpoint that answers 404 (one without those routes, such as an older Maple Local) instead of retrying on every flush for the rest of the page.
