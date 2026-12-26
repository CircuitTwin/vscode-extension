# CircuitTwin Board (VS Code, Cursor, and Code Composer Studio 20+ Extension)

Run and test firmware on simulated boards without leaving the editor: on your
own computer or on the CircuitTwin server, from VS Code, Cursor, or TI Code
Composer Studio 20+ (Eclipse Theia). Import KiCad/Altium designs, run suites
and fault matrices from the Test Explorer, read the findings in the Problems
panel, connect MCP servers for coding agents, and debug with Cortex-Debug.

Full documentation: [https://circuittwin.ai/docs/ide](https://circuittwin.ai/docs/ide).

## Getting Started

1. Install the CircuitTwin command-line tool `ct`
   ([how to](https://circuittwin.ai/docs/cli)). The extension runs `ct` for
   everything it does and finds it by itself.
2. Run **CircuitTwin: Sign In** from the Command Palette and approve this
   computer in your browser. Runs on your own computer need the sign-in too (or
   an offline licence).
3. Open the **CircuitTwin** view, choose **Use for Workspace** on a board, and
   run **CircuitTwin: Run Firmware Simulation**.

## Test Explorer

Suites (`ct/suite.yaml`, `*.suite.yaml`) and test matrices (`*.matrix.yaml`,
`*.matrix.json`) appear in the Testing view and run on your computer.

- Run everything, one file, or a single case. A failed case shows the checks
  that failed; the console output of every case is in the Test Results view.
- A matrix always runs as a whole. Its cells are listed, each with its own
  result, once it has been run.
- A case that relied on something the board model does not cover is inconclusive
  and shows as failed, never as passed.
- **Debug Test** on a case starts **Debug on CircuitTwin Board** with the
  case's firmware and board.

**CircuitTwin: Initialize Workspace (ct init)** writes a first `ct/suite.yaml`
for your project and, if you like, a GitHub Actions or GitLab CI workflow.

## Commands

- **CircuitTwin: Run Firmware Simulation**: builds if `circuittwin.buildTask` is
  configured and runs firmware locally (`ct run`) or hosted (`ct cloud run`),
  respecting `ct.toml` settings; a local run fills the Problems panel.
- **CircuitTwin: Run on CircuitTwin Board** / **Stop Run**: streams live hosted
  console output and run events into the **CircuitTwin Run** channel.
- **CircuitTwin: Watch Firmware & Re-run (ct watch)**: runs the project's suite,
  or its firmware on the workspace's board, again after every change.
- **CircuitTwin: Import KiCad/Altium Board**: runs `ct board import` against
  KiCad (`.kicad_sch`, `.kicad_pcb`), Altium netlists, Eagle, EasyEDA, ODB++, or
  IPC-2581 inputs, writes `.board.json` / `.import.json`, and publishes unmapped
  pins, missing twins, and CAD diagnostics to the **Problems** panel.
- **CircuitTwin: Open Live Board View**: shows the active board with its
  components and wires, the latest result, captured display images, waveform
  files, and links to the hosted run and the web app.
- **CircuitTwin: Run Fault Matrix**: runs `ct.test-matrix/1` configurations
  locally or via `--cloud` (`ct test matrix run`) and maps failure groups to the
  **Problems** panel.
- **CircuitTwin: Connect MCP Server** / **Register Local MCP Server for Agents**:
  configures `.vscode/mcp.json` (VS Code) and `.cursor/mcp.json` (Cursor) for
  local stdio (`ct mcp serve`) or hosted MCP endpoints while refusing symlinks.
- **CircuitTwin: Debug on CircuitTwin Board**: launches `ct cloud session up`
  and attaches **Cortex-Debug** (`marus25.cortex-debug`, installed separately) on
  `127.0.0.1:<port>`.
- **CircuitTwin: Sign In** / **Check Sign-in**: signs in through the browser, or
  with a personal access token, and shows the account in use.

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
