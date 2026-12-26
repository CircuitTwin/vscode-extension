# Changelog

All notable changes to the **CircuitTwin Board** extension will be documented in this file.

## [0.1.1] - 2026-12-26

### Added
- **Test Explorer**: suites (`ct/suite.yaml`, `*.suite.yaml`) and test matrices (`*.matrix.json`, `*.matrix.yaml`, `*.matrix.yml`) appear in the Testing view and run on your computer through `ct`. Run everything, one file or one case; a matrix runs as a whole and lists its cells with their results. The Test Results view has the checks that failed and the console output of each case.
- **Debug Test** on a case of a suite starts a debug session with that case's firmware and board (needs Cortex-Debug, as before).
- **Sign In** opens the browser to approve this computer, so no token has to be copied. Pasting a personal access token still works.
- **Initialize Workspace (ct init)** writes a first `ct/suite.yaml` and, if you choose, a GitHub Actions or GitLab CI workflow.
- **Watch Firmware & Re-run (ct watch)** runs the project's suite, or its firmware on the workspace's board, again after every change to the project or the built firmware.
- **Live Board View**: captured display images with zoom, waveform files, a link to the hosted run, and **Open in Web App**.

### Changed
- The Boards view's boards also run on this computer: the extension saves the chosen board under `.circuittwin/boards` first.
- The status bar and the Live Board View show the board's name instead of its id.
- Hosted runs use the board named in `ct.toml` when the workspace has none.

### Fixed
- When `ct` cannot run a simulation, a fault matrix or an import, its reason is shown.
- **Run Fault Matrix** counts the cells that passed, and no longer shows the report of an earlier run when a run cannot start.
- The Live Board View shows the console output and statistics of hosted runs.
- The status bar no longer stays busy after a failed upload, or until a message is dismissed.
- Long simulations and matrices are no longer stopped after two and five minutes.

## [0.1.0] - 2026-11-22

### Added
- **CircuitTwin > Boards** activity bar view with sign-in status, board listing, and workspace default selection.
- **Run on CircuitTwin Board** and **Stop Run** commands with optional pre-run build task, firmware ELF upload, and live UART / run event streaming.
- **Debug on CircuitTwin Board** launch configuration (`type: "circuittwin"`) bridging `ct cloud session up` to Cortex-Debug over loopback GDB (`-iex "set remotetimeout 60"`).
- **Register Local MCP Server for Agents** command writing `circuittwin-local` (`ct mcp serve`) into `.vscode/mcp.json`.
- Automatic `ct` CLI discovery across `%LOCALAPPDATA%\Programs\CircuitTwin\ct.exe`, `~/.local/bin/ct`, and `PATH`.
- Official CircuitTwin icon and Marketplace metadata for VS Code and Open VSX (Code Composer Studio 20+).
