/**
 * A revision is stored as CKEditor's data downcast output, which is not always self-contained: the
 * constructs whose visible content the note view builds at render time arrive here as empty
 * elements carrying metadata. Rendering the stored HTML on its own therefore shows less than the
 * note does, and in the case of a link preview shows nothing at all (#10707).
 */
import type { RevisionItem, RevisionPojo, RevisionSource } from "@triliumnext/commons";
import type { ComponentChildren } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";

import Component from "../../components/component";
import dialog from "../../services/dialog";
import { diffHtml } from "../../services/html_diff";
import server from "../../services/server";
import utils from "../../services/utils";
import { buildNote } from "../../test/easy-froca";
import { renderInto } from "../../test/render";
import { ParentComponent } from "../react/react_utils";
import RevisionsDialog, {
    RevisionContentDiff, RevisionContentText, seedLinkPreviewTitles
} from "./revisions";

vi.mock("../../services/i18n", () => ({ t: (key: string) => key }));
vi.mock("../../services/toast", () => ({ default: { showMessage: vi.fn() } }));
const copyHtmlWithToast = vi.hoisted(() => vi.fn());
vi.mock("../../services/clipboard_ext", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../services/clipboard_ext")>()),
    copyHtmlWithToast
}));
// The dialog's content, without Bootstrap's modal around it. The sidebar (the revision list)
// is rendered too, since the multi-select tests act on it.
vi.mock("../react/Modal", () => ({
    default: ({ children, sidebar, show }: { children: ComponentChildren; sidebar?: ComponentChildren; show: boolean }) =>
        (show ? <div className="modal-stub">{sidebar}{children}</div> : null)
}));

/**
 * Every fixture starts with a paragraph that is not the subject of its assertion: DOMPurify running
 * on happy-dom unwraps the outermost element of the fragment it is given (`<p>x</p>` sanitizes to
 * `x`), which real browsers do not do, so the element under test must not be the first one.
 */

/** Renders revision HTML and lets the reference-link lookups (froca, then the icon) settle. */
async function renderRevision(content: string, noteId = "revisedNote") {
    const container = renderInto(<RevisionContentText content={content} noteId={noteId} />);
    await vi.waitFor(() => expect(container.querySelector(".ck-content")).toBeTruthy());
    return container;
}

describe("RevisionContentText", () => {
    it("renders an icon & text link that is stored as an empty element", async () => {
        const container = await renderRevision(
            '<p>before</p><p><span class="link-mention" data-url="https://github.com/TriliumNext/Trilium/issues"'
            + ' data-title="Issues · TriliumNext/Trilium"></span></p><p>after</p>'
        );

        const mention = await vi.waitFor(() => {
            const el = container.querySelector<HTMLAnchorElement>("span.link-mention a.link-embed-mention");
            expect(el).toBeTruthy();
            return el;
        });
        expect(mention?.textContent).toBe("Issues · TriliumNext/Trilium");
        expect(mention?.getAttribute("href")).toBe("https://github.com/TriliumNext/Trilium/issues");
    });

    it("renders a card link preview that is stored as an empty element", async () => {
        const container = await renderRevision(
            '<p>before</p><section class="link-embed" data-url="https://example.com/post" data-title="A post"'
            + ' data-site-name="Example"></section>'
        );

        await vi.waitFor(() => {
            expect(container.querySelector("section.link-embed")?.textContent).toContain("A post");
        });
    });

    it("marks the list items whose first paragraph is aligned", async () => {
        const container = await renderRevision(
            "<p>before</p><ul><li><p style=\"text-align:center;\">a</p></li><li>b</li></ul>");

        await vi.waitFor(() => {
            expect([ ...container.querySelectorAll("li") ].map((item) => item.className))
                .toEqual([ "trilium-list-item-aligned-center", "" ]);
        });
    });

    it("resolves reference link titles against the current note tree", async () => {
        const note = buildNote({ title: "Target note" });
        const container = await renderRevision(
            `<p><a class="reference-link" href="#root/${note.noteId}">Stale title</a></p>`
        );

        // The stored title is whatever it was when the revision was taken; the note view replaces it
        // with the note's own, wrapped in the <span> the theme styles.
        await vi.waitFor(() => {
            const link = container.querySelector("a.reference-link > span");
            expect(link?.textContent).toContain("Target note");
        });
    });

    it("labels a reference to a block of the revised note by the text of the block", async () => {
        const note = buildNote({
            title: "Revised note",
            content: "<p data-trilium-block-id=\"b1\">Opening words</p>"
        });
        const href = `#root/${note.noteId}?block=b1`;
        const container = await renderRevision(
            `<p>before</p><p><a class="reference-link" href="${href}">x</a></p>`,
            note.noteId
        );

        const link = container.querySelector("a.reference-link");
        expect(link).not.toBeNull();
        await vi.waitFor(() => expect(link?.textContent).toBe("Opening words"));
    });

    it("leaves a preview without a URL alone rather than rendering an empty card", async () => {
        const container = await renderRevision('<p>before</p><p><span class="link-mention" data-title="No URL"></span></p>');

        expect(container.querySelector("a.link-embed-mention")).toBeNull();
    });
});

describe("RevisionContentDiff", () => {
    it("marks the list items whose first paragraph is aligned", async () => {
        const list = "<ul><li><p style=\"text-align:center;\">a</p></li><li>b</li></ul>";
        const container = renderInto(<RevisionContentDiff
            noteContent={`<p>before</p>${list}`}
            itemContent={`<p>after</p>${list}`}
            itemType="text"
        />);

        await vi.waitFor(() => {
            const items = container.querySelectorAll(".ck-content li");
            expect([ ...items ].map((item) => item.className))
                .toEqual([ "trilium-list-item-aligned-center", "" ]);
        });
    });
});

describe("RevisionsDialog", () => {
    afterEach(() => {
        vi.restoreAllMocks();
        copyHtmlWithToast.mockClear();
    });

    it("offers to copy the edited blocks of an excerpt, which cannot be restored", async () => {
        const { container, fullRevision } = await openDialog("fragment");
        const toolbar = container.querySelector(".revision-toolbar");
        expect(toolbar?.querySelector(".alert.alert-info")).not.toBeNull();
        expect(toolbar?.querySelector("button:has(.bx-history)")).toBeNull();
        const copy = toolbar?.querySelector<HTMLButtonElement>("button:has(.bx-copy)");
        expect(copy).toBeTruthy();

        await act(async () => copy?.click());
        await vi.waitFor(() => expect(copyHtmlWithToast).toHaveBeenCalledOnce());
        expect(copyHtmlWithToast).toHaveBeenCalledWith("<p>kept</p>");

        // Content that is not text is not copied.
        fullRevision.content = new Uint8Array([ 1 ]);
        await act(async () => copy?.click());
        await settle();
        expect(copyHtmlWithToast).toHaveBeenCalledOnce();
    });

    it("offers to restore any other revision, as the footer's main action on mobile", async () => {
        const desktop = await openDialog("manual");
        expect(desktop.container.querySelector(".revision-toolbar .alert")).toBeNull();
        expect(desktop.container.querySelector("button:has(.bx-copy)")).toBeNull();
        const restore = desktop.container
            .querySelector(".revision-toolbar-actions button.btn:has(.bx-history)");
        expect(restore?.classList.contains("btn-secondary")).toBe(true);

        vi.spyOn(utils, "isMobile").mockReturnValue(true);
        const mobile = await openDialog("manual");
        expect(mobile.container.querySelector(".revision-toolbar button:has(.bx-history)"))
            .toBeNull();
        const footerRestore = mobile.container
            .querySelector(".revision-detail-footer button.btn:has(.bx-history)");
        expect(footerRestore?.classList.contains("btn-primary")).toBe(true);
    });

    /** Opens the revisions of a text note whose one revision has `source`, once it is shown. */
    async function openDialog(source: RevisionSource) {
        const note = buildNote({ title: "Revised note", content: "<p>now</p>" });
        const revision: RevisionItem = {
            noteId: note.noteId, revisionId: "rev1", type: "text", mime: "text/html",
            title: "Revised note", source, dateCreated: "2026-01-01 10:00:00.000+0100"
        };
        const fullRevision: RevisionPojo = { ...revision, content: "<p>kept</p>" };
        vi.spyOn(server, "get").mockImplementation(async (url: string) =>
            (url === `notes/${note.noteId}/revisions` ? [ revision ] : fullRevision));
        const component = new Component();
        const container = renderInto(
            <ParentComponent.Provider value={component}>
                <RevisionsDialog />
            </ParentComponent.Provider>
        );
        await act(async () => {
            await component.handleEvent("showRevisions", { noteId: note.noteId });
        });
        await vi.waitFor(() => {
            expect(container.querySelector(".revision-toolbar-actions")).not.toBeNull();
        });
        return { container, fullRevision };
    }

    /** Lets the requests in flight finish. */
    async function settle() {
        await act(async () => {
            await new Promise((resolve) => setTimeout(resolve, 0));
        });
    }
});

describe("seedLinkPreviewTitles", () => {
    const mention = '<span class="link-mention" data-url="https://example.com/post" data-title="A post"></span>';

    /** The anchor the seeding put inside the preview, as the diff view would end up rendering it. */
    function seededLink(html: string) {
        const doc = new DOMParser().parseFromString(seedLinkPreviewTitles(html) ?? "", "text/html");
        return doc.querySelector<HTMLAnchorElement>("a.link-embed-mention");
    }

    it("fills a preview with a link carrying the title it displays", () => {
        const link = seededLink(`<p>x</p>${mention}`);
        expect(link?.textContent).toBe("A post");
        expect(link?.getAttribute("href")).toBe("https://example.com/post");
        expect(link?.closest("span.link-mention")).toBeTruthy();

        // No title was ever fetched for this one, so it is named the way the card would name it.
        const untitled = seededLink('<section class="link-embed" data-url="https://example.com/post"></section>');
        expect(untitled?.textContent).toBe("example.com");
    });

    it("leaves a preview naming nothing at all alone rather than adding an empty link", () => {
        expect(seededLink('<span class="link-mention"></span>')).toBeNull();
    });

    it("passes content it has nothing to do with straight through", () => {
        // Identity rather than a re-serialization, so an ordinary diff is untouched by this.
        const plain = "<p>x</p><p><a href='https://example.com'>y</a></p>";
        expect(seedLinkPreviewTitles(plain)).toBe(plain);
        expect(seedLinkPreviewTitles(undefined)).toBeUndefined();
    });

    it("leaves a preview that already carries text alone", () => {
        const filled = '<span class="link-mention" data-title="A post">Edited by hand</span>';
        expect(seedLinkPreviewTitles(filled)).toContain(">Edited by hand</span>");
    });

    it("lets the differ tell an added preview from a removed one", () => {
        const withPreview = seedLinkPreviewTitles(`<p>x</p><p>${mention}</p>`);
        const without = seedLinkPreviewTitles("<p>x</p>");

        const added = diffHtml(without ?? "", withPreview ?? "");
        const removed = diffHtml(withPreview ?? "", without ?? "");

        expect(added).toContain("diffins");
        expect(removed).toContain("diffdel");
        // Unseeded, `diffHtml()` emits these two byte-identical: the empty element carries no word
        // for it to compare, so neither direction produces a marker at all.
        expect(added).not.toBe(removed);
    });
});

describe("RevisionsDialog multi-select", () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    const REVISION_IDS = [ "rev1", "rev2", "rev3" ];

    /** Opens the revisions dialog of a text note with three revisions, plus a protected one if asked, once it is shown. */
    async function openDialogWithRevisions(withProtected = false) {
        const note = buildNote({ title: "Revised note", content: "<p>now</p>" });
        const revisions: RevisionItem[] = REVISION_IDS.map((revisionId, i) => ({
            noteId: note.noteId, revisionId, type: "text", mime: "text/html",
            title: "Revised note", source: "manual",
            dateCreated: `2026-01-0${i + 1} 10:00:00.000+0100`
        }));
        if (withProtected) {
            revisions.push({
                noteId: note.noteId, revisionId: "revProtected", type: "text", mime: "text/html",
                title: "Revised note", source: "manual", isProtected: true,
                dateCreated: "2026-01-04 10:00:00.000+0100"
            });
        }
        vi.spyOn(server, "get").mockImplementation(async (url: string) =>
            (url === `notes/${note.noteId}/revisions`
                ? revisions
                : { ...revisions.find((r) => url === `revisions/${r.revisionId}`)!, content: "<p>kept</p>" }));
        vi.spyOn(server, "remove").mockResolvedValue(undefined as never);
        const component = new Component();
        const container = renderInto(
            <ParentComponent.Provider value={component}>
                <RevisionsDialog />
            </ParentComponent.Provider>
        );
        await act(async () => {
            await component.handleEvent("showRevisions", { noteId: note.noteId });
        });
        await vi.waitFor(() => {
            expect(container.querySelectorAll(".revision-list .dropdown-item"))
                .toHaveLength(withProtected ? 4 : 3);
        });
        return { container, component };
    }

    function rowCheckboxes(container: HTMLElement) {
        return [ ...container.querySelectorAll<HTMLInputElement>(".revision-item-select input[type=checkbox]") ];
    }

    function selectAllCheckbox(container: HTMLElement) {
        return container.querySelector<HTMLInputElement>(".revision-list-header input[type=checkbox]")!;
    }

    it("selects and clears all revisions from the header checkbox", async () => {
        const { container } = await openDialogWithRevisions();
        expect(rowCheckboxes(container).some((box) => box.checked)).toBe(false);

        await act(async () => selectAllCheckbox(container).click());
        expect(rowCheckboxes(container).every((box) => box.checked)).toBe(true);
        expect(container.querySelector(".revision-list-header")?.textContent)
            .toContain("revisions.selected_count");

        await act(async () => selectAllCheckbox(container).click());
        expect(rowCheckboxes(container).some((box) => box.checked)).toBe(false);
    });

    it("toggles one revision from its checkbox without opening it", async () => {
        const { container } = await openDialogWithRevisions();
        // The first revision is shown on open.
        expect(container.querySelector(".dropdown-item.active")?.getAttribute("data-value"))
            .toBe("rev1");

        await act(async () => rowCheckboxes(container)[1].click());
        expect(rowCheckboxes(container)[1].checked).toBe(true);
        expect(rowCheckboxes(container)[0].checked).toBe(false);
        // The checkbox did not select the row: the first revision is still the one shown.
        expect(container.querySelector(".dropdown-item.active")?.getAttribute("data-value"))
            .toBe("rev1");
    });

    it("deletes the selected revisions after a confirmation", async () => {
        const { container } = await openDialogWithRevisions();
        const confirmSpy = vi.spyOn(dialog, "confirm").mockResolvedValue(true);

        await act(async () => rowCheckboxes(container)[0].click());
        await act(async () => rowCheckboxes(container)[2].click());

        const deleteButton = container.querySelector<HTMLButtonElement>(".revision-list-header button")!;
        expect(deleteButton.disabled).toBe(false);
        await act(async () => deleteButton.click());

        expect(confirmSpy).toHaveBeenCalledOnce();
        expect(vi.mocked(server.remove).mock.calls.map(([ url ]) => url))
            .toEqual([ "revisions/rev1", "revisions/rev3" ]);
        // The selection is cleared once the revisions are gone.
        await vi.waitFor(() => {
            expect(rowCheckboxes(container).some((box) => box.checked)).toBe(false);
        });
    });

    it("keeps the selection when the confirmation is declined", async () => {
        const { container } = await openDialogWithRevisions();
        vi.spyOn(dialog, "confirm").mockResolvedValue(false);

        await act(async () => selectAllCheckbox(container).click());
        await act(async () =>
            container.querySelector<HTMLButtonElement>(".revision-list-header button")!.click());

        expect(server.remove).not.toHaveBeenCalled();
        expect(rowCheckboxes(container).every((box) => box.checked)).toBe(true);
    });

    it("marks the select-all box indeterminate while only some revisions are selected", async () => {
        const { container } = await openDialogWithRevisions();

        await act(async () => rowCheckboxes(container)[0].click());
        expect(selectAllCheckbox(container).checked).toBe(false);
        expect(selectAllCheckbox(container).indeterminate).toBe(true);

        await act(async () => selectAllCheckbox(container).click());
        expect(selectAllCheckbox(container).checked).toBe(true);
        expect(selectAllCheckbox(container).indeterminate).toBe(false);
    });

    it("leaves a protected revision out of the selection while its session is locked", async () => {
        const { container } = await openDialogWithRevisions(true);
        const protectedBox = rowCheckboxes(container)[3];
        expect(protectedBox.disabled).toBe(true);

        // Select-all covers only the unlocked revisions.
        await act(async () => selectAllCheckbox(container).click());
        expect(rowCheckboxes(container).slice(0, 3).every((box) => box.checked)).toBe(true);
        expect(protectedBox.checked).toBe(false);

        // Deleting the selection removes exactly those three.
        vi.spyOn(dialog, "confirm").mockResolvedValue(true);
        await act(async () =>
            container.querySelector<HTMLButtonElement>(".revision-list-header button")!.click());
        await vi.waitFor(() => {
            expect(vi.mocked(server.remove).mock.calls.map(([ url ]) => url))
                .toEqual([ "revisions/rev1", "revisions/rev2", "revisions/rev3" ]);
        });
    });
});
