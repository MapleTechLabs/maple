# @maple/sdk-core

## 0.1.3

### Patch Changes

- Updated dependencies [4f5589f]
    - @maple/browser-session@0.1.3

## 0.1.2

### Patch Changes

- b45c0d8: A rotated session's event sink hands rows it has not sent (held back by ingest's backoff, or answered with a retry after the rotation) to the next session's sink instead of dropping them. The offline queue closes its database only after an in-flight resend settles, so batches it sent are deleted rather than sent again, and refuses stashes and resends once stopped.
- Updated dependencies [c50dd39]
- Updated dependencies [c50dd39]
- Updated dependencies [b45c0d8]
    - @maple/browser-session@0.1.2

## 0.1.1

### Patch Changes

- Updated dependencies [817980c]
    - @maple/browser-session@0.1.1
