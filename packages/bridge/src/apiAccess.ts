// The old registry hard-coded canEdit/canRun=false for every API model.
export function apiCapabilities(access: string = "run") {
  return { canEdit: access === "edit" || access === "run", canRun: access === "run" };
}
