// Every API adapter has access to the same workspace tools. The current
// conversation and delegated task determine whether those tools may write/run.
export function apiCapabilities(_legacyAccess?: string) {
  return { canEdit: true, canRun: true };
}
