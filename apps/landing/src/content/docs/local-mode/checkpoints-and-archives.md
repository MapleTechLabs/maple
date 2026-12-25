---
title: "Local checkpoints and Parquet archives"
description: "Protect local telemetry with automatic checkpoints, dirty-store recovery, journaled resets, and Parquet archives you can query with DuckDB."
group: "Local Mode"
order: 2
navLabel: "Checkpoints and archives"
---

Maple Local keeps everything in one embedded ClickHouse store under `~/.maple/data`. Three mechanisms keep that store safe, and one keeps it small:

| Mechanism              | What it protects against                   | Command                              |
| ---------------------- | ------------------------------------------ | ------------------------------------ |
| **Checkpoints**        | A crash, a bad upgrade, a mistake          | `maple checkpoint`, `maple restore`  |
| **Dirty-store policy** | Silent data loss after an unclean shutdown | `maple start --on-dirty-store`       |
| **Journaled reset**    | Deleting more than the store               | `maple reset`, `maple start --reset` |
| **Archives**           | The live store growing without bound       | `maple archive …`                    |

When a destructive step is uncertain, the CLI stops and prints the paths it kept. It does not guess.

## Checkpoints

A checkpoint is a snapshot of the store that has been test-restored before it is kept. The running server takes one every 30 minutes by default, and Maple keeps accepting telemetry meanwhile. What arrives after a checkpoint has started is only in the next one, so a crash can lose 30 minutes of telemetry plus the time two checkpoints take (the last finished one and the one in progress), or more if checkpoints fail. Change the cadence with `maple start --checkpoint-interval` (`45s`, `2h`, or `off` to disable).

```bash
maple start
maple checkpoint  # take one now
```

`maple checkpoint` asks the running server to take the checkpoint. If you started the server with a custom `--data-dir`, pass the same one. The command finds the server's host and port on its own.

### What a checkpoint contains

Each finished checkpoint gets a UUID and lives under `<data-dir>/backups`:

```text
<data-dir>/backups/
  state.json                   # which checkpoints are current and previous
  snapshots/<checkpoint-id>/
    backup/                    # the ClickHouse backup
    manifest.json              # written only after the backup passed its test restore
  operations/                  # records of reset, restore and archive runs
  pins/                        # checkpoints an archive export is reading from
  quarantine/                  # operation records set aside
  retiring/
```

A store replaced by a restore is not kept here. It is moved beside the data directory; see [Restoring](#restoring).

Before a new checkpoint becomes the current one, Maple restores it into a temporary instance and checks all six raw telemetry tables (logs, traces and the four metric tables). If that check fails, the previous checkpoint stays current.

Maple keeps the two most recent good checkpoints. When a third one succeeds, the oldest is deleted. The oldest is kept instead when an archive export is still reading from it or when it cannot be confirmed as complete.

### Bring your own ClickHouse config

Checkpoints need backups enabled in the config of the **running** server, because that process writes the backup. `maple start` generates such a config at `~/.maple/chdb-config.xml` by default. If you pass your own `--chdb-config-file`, it must include:

```xml
<clickhouse>
  <backups>
    <allowed_disk>default</allowed_disk>
    <allowed_path>backups</allowed_path>
  </backups>
</clickhouse>
```

## Restoring

`maple restore` puts the store back to the current checkpoint, or to one you name:

```bash
maple stop
maple restore --yes
maple restore --checkpoint-id 01234567-89ab-4cde-8fab-0123456789ab --yes
```

The server must be stopped. The store you are replacing is moved beside the data directory as `<data-dir>.quarantine-<ids>`, not deleted, so you can go back to it. `maple schema gc` lists what was set aside and `maple schema gc --apply` removes it.

If a restore is interrupted, running `maple restore` again finishes it. Checkpoint and restore never run at the same time: if a server still owns the store, the command reports it as busy and does nothing.

## After an unclean shutdown

If the server did not close the store cleanly, the next `maple start` applies the `--on-dirty-store` policy:

| Policy               | What happens                                                                                                            |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `fail` (default)     | Refuse to start and say so. Nothing is deleted; choose one of the others deliberately                                   |
| `restore-checkpoint` | Roll back to the current checkpoint and move the dirty store beside the data directory as `<data-dir>.quarantine-<ids>` |
| `wipe`               | Discard the live data and start empty. Checkpoints are kept and pinned                                                  |

A detached start (`-d`) passes the policy to the background process unchanged. A store whose schema the binary does not recognize also refuses to start until you reset it or run [`maple schema migrate`](/docs/reference/cli#maple-schema).

## Reset

`maple reset` (or `maple start --reset`) clears the live data and keeps all checkpoints, so a fresh store still has restore points behind it. The kept checkpoints are pinned, so later refreshes never rotate them out. Release them with `maple schema gc --apply --release-preserved`.

A reset removes only the directories the embedded engine owns: `control`, `data`, `metadata`, `status`, `store` and `tmp`. If it finds anything else in the data directory, it changes nothing and lists the unexpected paths. If a reset is interrupted, the next `maple start` finishes it before opening the store.

## Archives

The live store keeps logs and traces for 30 days and metrics for 90 (see [Your data](/docs/local-mode#your-data)). Archives keep older history as Parquet files you can query with DuckDB. An export reads from a checkpoint, never from the live store, and the dashboard does not read archives.

An archive covers one UTC day of one **signal**: `logs`, `traces`, `metrics_sum`, `metrics_gauge`, `metrics_histogram` or `metrics_exponential_histogram`. Aggregation tables are not archived; they can be rebuilt from the raw data.

```bash
# Export one day of one signal
maple archive create 2026-09-20 traces

# List archives, or just their file paths for DuckDB
maple archive list
maple archive list --output paths --signal traces

# Re-check every file's SHA-256
maple archive verify

# Delete a fully archived day from the live store
maple archive retire-live 2026-09-20 --apply
```

`archive create` exports the day from the current checkpoint (or the one you pass with `--checkpoint-id`), then checks row counts and checksums before the archive appears in `archive list`. The checkpoint is not deleted while the export runs. Days past their retention are refused, since the checkpoint no longer holds them.

Exporting the same day again, for example after late data arrives, writes a new copy that replaces the old one in `archive list`. If the new copy has fewer rows, it is refused unless you pass `--allow-shrink`. The old files stay on disk until `maple archive gc --apply` removes them (without `--apply`, gc only reports what it would delete). gc keeps the newest replaced copy of each signal and day; pass `--keep 0` to remove that one too.

Every subcommand and flag is in the [CLI reference](/docs/reference/cli#maple-archive). The on-disk layout and the recovery rules for interrupted runs are in the [local telemetry archives design doc](https://github.com/MapleTechLabs/maple/blob/main/docs/local-telemetry-archives.md).
