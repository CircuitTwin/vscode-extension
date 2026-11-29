# Changelog

All notable changes to the **CircuitTwin Board** extension will be documented in this file.

## [0.1.0] - 2026-11-22

### Added
- **CircuitTwin > Boards** activity bar view with sign-in status, board listing, and workspace default selection.
- **Run on CircuitTwin Board** and **Stop Run** commands with optional pre-run build task, firmware ELF upload, and live UART / run event streaming.
- **Debug on CircuitTwin Board** launch configuration (`type: "circuittwin"`) bridging `ct cloud session up` to Cortex-Debug over loopback GDB (`-iex "set remotetimeout 60"`).
- **Register Local MCP Server for Agents** command writing `circuittwin-local` (`ct mcp serve`) into `.vscode/mcp.json`.
- Automatic `ct` CLI discovery across `%LOCALAPPDATA%\Programs\CircuitTwin\ct.exe`, `~/.local/bin/ct`, and `PATH`.
- Official CircuitTwin icon and Marketplace metadata for VS Code and Open VSX (Code Composer Studio 20+).
