// A leaf module: engine adapters need this check, and statusService.ts would lead them back to the chat runner.

// Claude session ids are UUIDs; anything else (e.g. "--dangerously-skip-permissions") must never reach `--resume`.
const RESUMABLE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isResumableSessionId(id: string | undefined): id is string {
  return id !== undefined && RESUMABLE_SESSION_ID.test(id);
}
