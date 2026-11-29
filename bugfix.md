# Bugfix: Geschützte Notizen konnten per API gelöscht werden (Issue #12771)

Branch: `vibe/fix-protected-note-deletion-f03bed`
Upstream-Issue: https://github.com/TriliumNext/Trilium/issues/12771 ("Clients allow deletion of protected notes", gemeldet gegen v0.107.0)
Basis: Fork `tioannidis/Trilium`, main @ `66abb2a115` (v0.108.0)

## Problem

Jeder inhaltliche API-Zugriff verweigert geschützte Notizen konsistent (PATCH, Content-GET/PUT, Export → `NOTE_IS_PROTECTED`), aber **sämtliche Lösch-Endpunkte nicht**. Reproduktion gegen die ungefixte Version (temporärer Vitest-Spec, danach gelöscht), jeweils mit einer Notiz mit `isProtected = true`:

| Pfad | Vor dem Fix |
|---|---|
| `DELETE /etapi/notes/:noteId` | 204, Notiz soft-gelöscht |
| `DELETE /etapi/branches/:branchId` | 204, Branch gelöscht |
| `POST /api/delete-notes` (Web-/Mobile-Client-Pfad) | 204, `notes.isDeleted = 1` in DB |

Dazu ohne Guard: `DEL /api/notes/:noteId`, `DEL /api/branches/:branchId`, `DEL /api/attachments/:attachmentId`, `DELETE /etapi/attachments/:attachmentId`. Auch `BNote.deleteNote()` und `BBranch.deleteBranch()` prüfen nicht. Der Sync-Pfad (`services/sync.ts`, `sync_update.ts`) enthält ebenfalls keinen Check — dort bewusst **nicht** geändert, weil ein Server-seitiger Sync-Konflikt die Folge wäre (UI löscht geschützte Notizen derzeit serverseitig mit).

## Fix

Neuer gemeinsamer Guard in `packages/trilium-core/src/routes/helpers.ts`:

- `assertDeletable(noteOrAttachment)` — wirft `ValidationError` (400), wenn `isProtected && !protectedSessionService.isProtectedSessionAvailable()`. Das ist derselbe Gate, den die Content-Routen in `downloadData` bereits verwenden: ohne entsperrte Protected-Session (Passwort) kann niemand per API löschen; mit entsperrter Session bleibt das UI-Verhalten unverändert.

Interne API (Session-Auth, Gate abhängig von der Protected-Session):

- `packages/trilium-core/src/routes/api/notes.ts` — `deleteNote()` (DEL /api/notes/:noteId) und `deleteNotes()` (POST /api/delete-notes, Check pro Branch **vor** jeglicher Löschung, damit der Throw die ganze Batch-Transaktion zurückrollt)
- `packages/trilium-core/src/routes/api/branches.ts` — `deleteBranch()` (DEL /api/branches/:branchId, prüft `branch.getNote()`)
- `packages/trilium-core/src/routes/api/attachments.ts` — `deleteAttachment()` (DEL /api/attachments/:attachmentId)

ETAPI (Token-Auth, **unbedingte** Weigerung — konsistent zu allen anderen ETAPI-Routen, die geschützte Entitäten auch bei offener Protected-Session verweigern):

- `apps/server/src/etapi/notes.ts` — `DELETE /etapi/notes/:noteId` → 400 `NOTE_IS_PROTECTED`
- `apps/server/src/etapi/branches.ts` — `DELETE /etapi/branches/:branchId` → 400 `NOTE_IS_PROTECTED` (Notiz des Branches)
- `apps/server/src/etapi/attachments.ts` — `DELETE /etapi/attachments/:attachmentId` → 400 `ATTACHMENT_IS_PROTECTED`

## Tests

Neu hinzugefügt (7 Fälle):

- `apps/server/spec/etapi/delete-entities.spec.ts` — ETAPI DELETE verweigert geschützte Notiz / Branch einer geschützten Notiz / geschützten Attachment (je 400 mit `NOTE_IS_PROTECTED` bzw. `ATTACHMENT_IS_PROTECTED`, Entität bleibt bestehen). Protection wird per SQL gesetzt, weil `becca.getAttachment()` die Row jedes Mal neu aus der DB liest.
- `packages/trilium-core/src/routes/api/notes.spec.ts` — `DEL /api/notes/:id` verweigert geschützte Notiz bei geschlossener Session (400, `isDeleted` bleibt 0) und erlaubt sie bei offener Session (`setDataKey`, 204, `isDeleted` = 1); Batch `POST /api/delete-notes` mit geschützter Notiz in der Auswahl → 400 und **nichts** wird gelöscht (Rollback inkl. ungeschützter Notiz in derselben Auswahl).
- `packages/trilium-core/src/routes/api/branches.spec.ts` — `DEL /api/branches/:id` verweigert Branch einer geschützten Notiz (400, Branch und Notiz bleiben ungelöscht).
- `packages/trilium-core/src/routes/api/attachments.spec.ts` — `DEL /api/attachments/:id` verweigert geschütztes Attachment (400, `isDeleted` bleibt 0).

Ausgeführt (aus `apps/server`, dort laufen auch die Core-Specs):

```
pnpm exec vitest run \
  ../../packages/trilium-core/src/routes/api/notes.spec.ts \
  ../../packages/trilium-core/src/routes/api/branches.spec.ts \
  ../../packages/trilium-core/src/routes/api/attachments.spec.ts \
  spec/etapi/delete-entities.spec.ts
# Test Files 4 passed (4) — Tests 142 passed (142)

pnpm exec vitest run spec/etapi
# Test Files 35 passed (35) — Tests 184 passed (184)  (Regression ETAPI komplett)

pnpm typecheck
# No errors found.
```

Hinweis zu Lint: `eslint -c eslint.format.config.mjs` auf den betroffenen Dateien meldet auf `main` bereits 293 Verstöße (v. a. max-len/quote-props im bestehenden Stil der ETAPI-Dateien); die neuen Zeilen folgen dem jeweiligen Datei-Stil. CI-Gate laut `.github/workflows/dev.yml` ist `pnpm typecheck` + Tests — beides grün.

## Ergebnis nach dem Fix

| Pfad | Geschützte Notiz, Session geschlossen / ETAPI |
|---|---|
| `DELETE /etapi/notes/:noteId` | 400 `NOTE_IS_PROTECTED` |
| `DELETE /etapi/branches/:branchId` (Notiz geschützt) | 400 `NOTE_IS_PROTECTED` |
| `DELETE /etapi/attachments/:attachmentId` ( geschützt) | 400 `ATTACHMENT_IS_PROTECTED` |
| `DEL /api/notes/:noteId` | 400, solange Protected-Session geschlossen |
| `POST /api/delete-notes` | 400, ganze Auswahl rollt zurück |
| `DEL /api/branches/:branchId` | 400, solange Protected-Session geschlossen |
| `DEL /api/attachments/:attachmentId` | 400, solange Protected-Session geschlossen |

Mit entsperrter Protected-Session bleiben die internen Routen für das UI unverändert nutzbar.
