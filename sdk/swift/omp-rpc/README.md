# OmpRpc

Swift types for omp's [RPC protocol](../../../docs/rpc.md), for an app that follows and controls a session on another computer (see [Remote access](../../../docs/remote.md)).

- `Wire` holds every event, message and response. `Wire.Command` holds every command, each with its `Response` type.
- An event, a value or a field from a newer omp does not fail: it arrives as `.unknown` or is left out.
- `Sources/OmpRpc/Wire.swift` is generated. Change `packages/coding-agent/src/modes/rpc/wire`, then run `bun run gen:rpc`.

`swift test` decodes frames recorded from a live session.
