# 20261215-1417-gated-architecture-review Keep session cleanup and target edits consistent

- **status**: draft
- **createdAt**: 2026-12-15 14:17
- **approvedAt**: (pending)
- **relatedTask**: 20261215-1412-gated-architecture-review

## Context

The initial clean tree was `ad3d8142`. Two SSH commits arrived before the isolated build. The build used `eba9ca055dd77b6d1f023fa29c1f8f650987ba26`. The workspace also acquired a separate formatting change in the SSH server.

The session bulk delete handler loads a list of IDs but deletes by the current end state. The target drawer reconstructs options when editing a target. Both paths need checks against stored data.

## Proposal

Verify the affected flows on disposable SQLite data, then limit changes to the confirmed inconsistencies.

## Risks

Database changes and filesystem changes can fail independently. Target edit operations must preserve fields outside the form.

## Scope

Session and recording lifecycle, target updates and target listing in the current single-process architecture.

## Alternatives

Separate fixes into independently testable changes.

## Annotations

Pending review.
