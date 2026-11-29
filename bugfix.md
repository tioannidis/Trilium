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

## Nachtrag: Unabhängige Verifikation (Review)

Geprüft auf `vibe/fix-protected-note-deletion-f03bed` gegen `main` (`66abb2a115`), Node 24.22.3/pnpm 12.22.0, frische Installation.

### Reproduktion auf `main`

Die neuen Specs des Branches wurden in einem temporären Worktree gegen `main` ausgeführt. Von den **8 neu hinzugefügten Tests** (7 Guard-Fälle + der Positivfall „offene Session“) sind **7 rot, 1 grün**:

| Neuer Test | Ergebnis auf `main` |
|---|---|
| `DELETE /etapi/notes/:noteId` (geschützt) | **204 statt 400** |
| `DELETE /etapi/branches/:branchId` (Notiz geschützt) | **204 statt 400** |
| `DELETE /etapi/attachments/:attachmentId` (geschützt) | **204 statt 400** |
| `DELETE /api/notes/:noteId` (Session zu) | **204 statt 400**, `isDeleted = 1` |
| `POST /api/delete-notes` mit geschützter Notiz | **204 statt 400**, beide Notizen gelöscht |
| `DELETE /api/branches/:branchId` (Notiz geschützt) | **204 statt 400** |
| `DELETE /api/attachments/:attachmentId` (geschützt) | **204 statt 400** |
| „erlaubt Löschen bei offener Session“ | grün (erwartungsgemäß, prüft den Guard nicht) |

### Verifikation auf dem Branch

| Lauf | Ergebnis |
|---|---|
| 4 geänderte Spec-Dateien (Server-Runner) | 4 Dateien, **142 Tests grün** |
| `spec/etapi` komplett | 35 Dateien, **184 Tests grün** |
| Dieselben 3 Core-Specs im Standalone-Runner | 3 Dateien, **135 Tests grün** |
| `pnpm typecheck` | **No errors found** |

Die direkt adressierten Endpunkte verhalten sich wie behauptet, inklusive Batch-Rollback auf SQL-Ebene. Der Fix ist dennoch **nicht vollständig**:

### Befund 1 – Umgehung über einen Vorfahren (kritisch)

Der Guard prüft nur die Notiz des jeweiligen Branches (`notes.ts:561`, `branches.ts:223`), nicht den Teilbaum; `BBranch.deleteBranch()` löscht Kinder rekursiv (`bbranch.ts:141-205`). Mit geschlossener Session verifiziert:

```
DELETE /api/notes/<ungeschützter Parent>     → 204, geschütztes Kind: isDeleted = 1
  ...?eraseNotes=true&last=true              → 204, geschütztes Kind endgültig gelöscht
DELETE /etapi/notes/<ungeschützter Parent>   → 204, geschütztes Kind: isDeleted = 1
POST /api/delete-notes (Parent-Branch)       → dito
POST /api/notes/erase-deleted-notes-now      → löscht das soft-gelöschte geschützte Kind endgültig
```

Damit ist die vom Issue geforderte Eigenschaft („cannot be bypassed“) nicht erfüllt. Der Guard muss den **gesamten zu löschenden Teilbaum** prüfen; `erase-deleted-notes-now`/`erase-unused-attachments-now` sind zusätzlich ungeprüft. Das LLM/MCP-Tool `delete_note` verweigert geschützte Notizen direkt, hat aber über `getSubtree()` dieselbe Lücke.

### Befund 2 – Batch-Route hinterlässt inkonsistenten Becca-Cache (hoch)

Der Guard sitzt **innerhalb** der Schleife (`notes.ts:561`). Enthält die Auswahl zuerst eine ungeschützte, dann eine geschützte Notiz, ist die erste bereits gelöscht; der Throw rollt nur SQL zurück. `markAsDeleted()` feuert `ENTITY_DELETED`, worauf der Becca-Loader Notiz und Branch sofort aus dem Cache entfernt (`becca_loader.ts:322-338`) – ohne Rollback. Verifiziert:

```
POST /api/delete-notes [open, protected] → 400
  DB:                  open.isDeleted = 0, protected.isDeleted = 0
  becca:               open fehlt, Branch fehlt
  GET /api/notes/open  → 404
```

Die Notiz ist bis zum Serverneustart aus Serversicht verschwunden, obwohl sie in der DB liegt. Der Kommentar „Checked before anything is deleted …“ (`notes.ts:560`) ist falsch; der Test (`notes.spec.ts:1221-1239`) prüft nur SQL und deckt das nicht auf. Der Check muss als **Vorab-Prüfung über die gesamte Auswahl** laufen, bevor der erste Branch gelöscht wird, und der Test anschließend `GET /api/notes/<open>` bzw. `becca.getNote()` prüfen.

### Befund 3 – Über-Restriktion bei Klon-/Weak-Branches (mittel)

`assertDeletable` verweigert jeden Branch einer geschützten Notiz, auch wenn die Notiz gar nicht gelöscht würde: eine geschützte Notiz mit zwei Parents kann bei geschlossener Session nicht entklont werden (`DELETE /api/branches/:id`, `POST /api/delete-notes` ohne `deleteAllClones`, ETAPI-Branch-Delete) – obwohl nur der Branch verschwindet. Der Guard sollte prüfen, ob die Notiz tatsächlich gelöscht wird (`eraseNotes || deleteAllClones || keine andere starke Parent-Branch`).

### Befund 4 – Dokumentation und Produktentscheidung (mittel)

Die User Guide sagt aktuell das Gegenteil: „… they can still **delete** or move them outside of the protected session“ (`docs/User Guide/User Guide/Basic Concepts and Features/Notes/Protected Notes.md:7`). Ein Maintainer hat dieses Verhalten 2025 als „by design“ bezeichnet (Issue #6177); #12771 ist offen und ohne Maintainer-Antwort. Der Fix kehrt eine dokumentierte Design-Entscheidung um und braucht daher eine Maintainer-Freigabe sowie im selben Commit: Anpassung von `Protected Notes.md` + `pnpm edit-docs:sync-docs` und einen `.changelog`-Eintrag (derzeit nur README vorhanden).

### Befund 5 – Prozess/Hygiene (gering)

- Commit-Subject nutzt `(upstream #12771)` statt `(closes #12771)`; das Issue wird damit nicht geschlossen und die Changelog-Ausnahme greift nicht.
- `bugfix.md` liegt mit im Commit am Repo-Root; das Arbeitsdokument gehört in die PR-Beschreibung.
- Einige neue Zeilen überschreiten die 100-Zeichen-Grenze (u. a. `helpers.ts:2`, `:71`, ETAPI-Meldungen). CI lintet nicht, aber es widerspricht der Hausordnung.
- Sync-Pfad bleibt bewusst ungeprüft (Restrisiko für Sync-Zugang); das sollte im PR explizit benannt werden.

### Fazit

Der Fix löst die **direkt genannten** Endpunkte korrekt (Red→Green belegt, inkl. Standalone und Typecheck), ist aber **so nicht mergebar**: geschützte Notizen lassen sich weiterhin über einen Vorfahren – sogar endgültig – löschen, und die Batch-Route kann bei gemischter Auswahl den Becca-Cache inkonsistent zurücklassen. Dazu kommen die Über-Restriktion bei Klon-Branches sowie fehlende Doku-/Changelog-Anpassung und die offene Produktentscheidung.
