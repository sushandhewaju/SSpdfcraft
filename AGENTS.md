# AGENTS.md

Rules for working in the **SSpdfcraft** repository:

## Stack & Structure
- **Backend:** Go (`main.go`, `internal/`).
- **Frontend:** Vanilla JS + Vite (`web/src/`, `web/index.html`).
- **Tests:** Go unit tests (`go test ./...`) and Playwright E2E tests (`web/tests/`).

## Hard Constraints
- **100% Offline:** The app must work fully offline — no CDNs, no external network calls, and no telemetry.
- **Generated Artifacts:** Never open or hand-edit `web/dist` or `SSpdfcraft.exe`.
- **Focused Scope:** Read only the files the task needs. No unrelated refactors.
- **Dependencies:** Ask the user before adding any dependency larger than 1 MB.

## Verification
- A fix is done **only** when a test reopens the **output file** and checks its contents.
- Commit after each section passes. Never start the next section on top of a broken build.
