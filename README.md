# CircuitTwin Board (VS Code, Cursor, and Code Composer Studio 20+ Extension)

Simulate firmware locally or in the cloud, import KiCad/Altium hardware
designs, run fault matrices, inspect Problems panel diagnostics, connect MCP
servers for coding agents, and debug virtual silicon directly from VS Code,
Cursor, or TI Code Composer Studio 20+ (Eclipse Theia).

Full documentation: [https://circuittwin.ai/docs/ide](https://circuittwin.ai/docs/ide).

## Commands

- **CircuitTwin: Run Firmware Simulation**: builds if `circuittwin.buildTask` is
  configured and runs firmware locally (`ct run`, including offline licence /
  local catalog workflows) or hosted (`ct cloud run`), respecting `ct.toml`
  settings and populating Problems diagnostics and the Status Bar.
- **CircuitTwin: Run on CircuitTwin Board** / **Stop Run**: streams live hosted
  console output and run events into the **CircuitTwin Run** channel.
- **CircuitTwin: Import KiCad/Altium Board**: runs `ct board import` against
  KiCad (`.kicad_sch`, `.kicad_pcb`), Altium netlists, Eagle, EasyEDA, ODB++, or
  IPC-2581 inputs, writes `.board.json` / `.import.json`, and publishes unmapped
  pins, missing twins, and CAD diagnostics to the **Problems** panel.
- **CircuitTwin: Open Live Board View**: opens an interactive workspace panel
  showing active board topology, mapped components/wires, latest simulation
  verdict, and quick actions.
- **CircuitTwin: Run Fault Matrix**: runs `ct.test-matrix/1` configurations
  locally or via `--cloud` (`ct test matrix run`) and maps SARIF findings and
  failure groups directly to the **Problems** panel.
- **CircuitTwin: Connect MCP Server** / **Register Local MCP Server for Agents**:
  configures `.vscode/mcp.json` (VS Code) and `.cursor/mcp.json` (Cursor) for
  local stdio (`ct mcp serve`) or hosted MCP endpoints while refusing symlinks.
- **CircuitTwin: Debug on CircuitTwin Board**: launches `ct cloud session up`
  and attaches **Cortex-Debug** (`marus25.cortex-debug`) on `127.0.0.1:<port>`.

## Workspace `ct.toml` Support & Diagnostics

The extension ships `schemas/ct.toml.schema.json`
(contributed via `jsonValidation` for `ct.config.json` and validated natively
with completions and hover help for `ct.toml`):

```toml
[project]
name = "motor-controller"
board = "nucleo-f767zi"
target_mcu = "STM32F767ZI"

[firmware]
elf = "build/firmware.elf"

[run]
mode = "local"
max_ms = 2000
unmodelled = "behavioural"

[test]
matrix = "ct/faults.matrix.yaml"
```

## Cross-Platform `ct` CLI Detection

Automatically checks `circuittwin.ctPath`, standard install folders across
Windows (`%LOCALAPPDATA%\Programs\CircuitTwin\ct.exe`, `%USERPROFILE%\.local\bin\ct.exe`),
macOS (`/opt/homebrew/bin/ct`, `/usr/local/bin/ct`, `~/.local/bin/ct`), Linux
(`~/.local/bin/ct`, `/usr/local/bin/ct`, `/usr/bin/ct`), workspace Cargo build
outputs (`target/release`), and `PATH`.

## Building & Type-Checking

```sh
npm ci
npm run compile
npx tsc --noEmit
```

Or on Windows:

```powershell
powershell -NoProfile -File build.ps1
```

## License

MIT
