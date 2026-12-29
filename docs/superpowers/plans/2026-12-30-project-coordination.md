# Project coordination implementation plan

**Goal** One accountable lead per project, one control center, verifiable integration and idle installation.

**Architecture** Electron main owns account-local plans, permissions and release state. The UI and authenticated per-turn bridge use separate command sets. Git and update adapters validate actual state at each irreversible step.

**Stack** TypeScript, React, Electron, Node test, Git, GitHub Actions.

**Spec** [Approved design](../specs/2026-12-30-project-coordination-design.md)

## Global constraints

Default to self-management, opt into full automation per project. Keep unrelated working copies and active tasks intact. Test using isolated profiles and repositories. Never publish unverified content.

## Review focus

- Changing accounts invalidates old plans and queued instructions.
- Manual inclusion survives retries and a changed commit invalidates acceptance.
- Dropping a module while a build runs must prevent publication.
- A newly queued turn must cancel a 30 second quiet period.
- A notification deep link must still find an archived or pending action.

## Implementation

- [x] Add desktop/test/coordination.test.mjs using the real store in a temporary folder. Assert defaults, locked inclusion, expiry on revision change, account separation and exclusion. Run node --test test/coordination.test.mjs before and after adding shared/coordination.ts and main/coordination.ts. Store one project plan per owner, append bounded decision history.
- [x] Extend bridge projectConversations with authenticated coordinator operations. Exercise an ordinary lead, plan mode and an excluded target in desktop/test/project-conversations.test.mjs. Connect runs.ts, index.ts and preload to load plans, pin leads, recheck queued deliveries and schedule deduplicated events. Run bridge and desktop tests.
- [x] Verify navigation, setup, overrides, pending filters and history in renderer tests. Implement App.tsx, ControlCenter.tsx and associated controls using listCoordination, coordinate and onCoordinationChanged. Run test:renderer and test:actions.
- [x] Test candidate generation, conflicting baselines and a late pause with temporary repositories. Implement main/coordinationGit.ts createModuleTree, registeredTree and runRelease with a current revision guard. Build candidates without publishing and verify both platform packages before publication.
- [x] Test a second project starting during a quiet period and revoked grants. Connect main/idleUpdate.ts to updater.ts and tray.ts. Check version, digest, all tasks and inventory before and after installation.
- [ ] Run accounts, bridge, desktop, typecheck, renderer, action and workflow suites. Commit reviewed files only. Recheck remote main, run hosted gates, verify release and wait for all old-client jobs before updating the installed application.
