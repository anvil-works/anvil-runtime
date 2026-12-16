import { expect, it } from "@rstest/core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";

function transpileUpdateDropMode() {
    // Exercise drop-mode setup without starting the designer's UI and Python environment.
    const filename = resolve("../../platform/runtime-client/js/designer/edit-state.ts");
    const source = ts.createSourceFile(filename, readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true);
    const neededNames = new Set(["getDropZoneBounds", "getDropZoneAnchor", "updateDropMode"]);
    const statements = source.statements.filter((statement) => {
        if (ts.isFunctionDeclaration(statement) && statement.name && neededNames.has(statement.name.text)) {
            return true;
        }
        if (ts.isVariableStatement(statement)) {
            return statement.declarationList.declarations.some(
                (decl) => ts.isIdentifier(decl.name) && neededNames.has(decl.name.text)
            );
        }
        return false;
    });
    expect(statements.length).toBe(neededNames.size);
    const snippet = statements.map((s) => s.getText(source).replace(/^export /, "")).join("\n");
    return ts.transpileModule(snippet, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
}

it("keeps the container's default layout properties when dropping onto an empty placeholder", async () => {
    const outputText = transpileUpdateDropMode();

    const element = () => ({
        setAttribute() {},
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 300, height: 40 }),
    });
    const placeholderElement = element();
    const panel = {
        anvil$hooks: {
            domElement: element(),
            enableDropMode: () => [
                { element: element(), dropInfo: { layout_properties: { grid_position: "BEFORE,COL" } } },
                {
                    element: element(),
                    defaultDropZone: true,
                    dropInfo: { layout_properties: { grid_position: "DEFAULT,COL" }, minChildIdx: 1, maxChildIdx: 1 },
                },
            ],
        },
    };
    const editState = {
        editingForm: { pyComponent: { anvil$hooks: {}, anvil$yamlCarrier: {} } },
        componentsByName: new Map([["column_panel_1", panel]]),
        emptyPlaceholdersByComponent: new WeakMap([[panel, { anvil$hooks: { domElement: placeholderElement } }]]),
        dropZones: new Map(),
        dropZonesByComponent: new Map(),
        dropZonesBySlot: new Map(),
    };
    const context = createContext({
        editState,
        persistentEditState: { creating: { type: "component" } },
        nextDropZoneId: 1,
        clearDropZoneParting: () => {},
        walkFloatingPanels: () => [],
        windowRpc: { raiseEvent() {} },
    });
    await runInContext(`${outputText}\nupdateDropMode();`, context);

    expect(editState.dropZones.size).toBe(1);
    const [dropZone] = editState.dropZones.values();
    expect(dropZone.element).toBe(placeholderElement);
    expect(dropZone.dropInfo).toEqual({
        layout_properties: { grid_position: "DEFAULT,COL" },
        minChildIdx: 0,
        maxChildIdx: 0,
    });
});

it("uses virtual dropzone bounds and anchorElement without marking adjacent virtual zones expandable", async () => {
    const outputText = transpileUpdateDropMode();

    const mkElement = (containsTarget?: unknown) => ({
        setAttribute() {},
        getBoundingClientRect: () => ({ x: 0, y: 0, width: 0, height: 0, left: 0, top: 0, right: 0, bottom: 0 }),
        contains: (other: unknown) => other === containsTarget,
    });
    const hostAnchor = mkElement();
    const draggedChildAnchor = mkElement();
    const draggedElement = mkElement(draggedChildAnchor);
    const detachedA = mkElement();
    const detachedB = mkElement();
    const detachedDragged = mkElement();
    const rectA = { x: 10, y: 20, width: 300, height: 0, left: 10, top: 20, right: 310, bottom: 20 };
    const rectB = { x: 10, y: 28, width: 300, height: 0, left: 10, top: 28, right: 310, bottom: 28 };
    const rectDragged = { x: 10, y: 50, width: 100, height: 0, left: 10, top: 50, right: 110, bottom: 50 };

    const container = {
        anvil$hooks: {
            domElement: hostAnchor,
            enableDropMode: () => [
                { element: detachedA, anchorElement: hostAnchor, expandable: false, getBounds: () => rectA, dropInfo: {} },
                { element: detachedB, anchorElement: hostAnchor, expandable: false, getBounds: () => rectB, dropInfo: {} },
                {
                    element: detachedDragged,
                    anchorElement: draggedChildAnchor,
                    expandable: false,
                    getBounds: () => rectDragged,
                    dropInfo: {},
                },
            ],
        },
    };
    const walkedAnchors: unknown[] = [];
    const editState = {
        editingForm: { pyComponent: { anvil$hooks: {}, anvil$yamlCarrier: {} } },
        componentsByName: new Map([["grid_container", container]]),
        emptyPlaceholdersByComponent: new WeakMap(),
        ancestorsByComponent: new Map(),
        componentsByDomNode: new WeakMap(),
        dropZones: new Map(),
        dropZonesByComponent: new Map(),
        dropZonesBySlot: new Map(),
        dragState: {
            objects: [{ object: { type: "component", data: { name: "dragged_card" } }, element: draggedElement }],
        },
    };
    const context = createContext({
        editState,
        persistentEditState: { creating: null, pasting: null },
        nextDropZoneId: 1,
        clearDropZoneParting: () => {},
        walkFloatingPanels: (el: unknown) => {
            walkedAnchors.push(el);
            return [];
        },
        maxDistanceBetweenRects: () => 8,
        windowRpc: { raiseEvent() {} },
    });
    await runInContext(`${outputText}\nupdateDropMode();`, context);

    expect(walkedAnchors).toEqual([hostAnchor, hostAnchor, draggedChildAnchor]);
    expect(editState.dropZones.size).toBe(2);
    expect(editState.dropZones.has(detachedDragged)).toBe(false);
    expect(editState.dropZones.get(detachedA).originalBounds).toEqual(rectA);
    expect(editState.dropZones.get(detachedA).expandable).toBe(false);
    expect(editState.dropZones.get(detachedB).expandable).toBe(false);
});

it("keeps HtmlComponent APPENDABLE_CONTAINER_TAGS in sync with serializer appendable-container-tags", () => {
    const htmlComponentSource = readFileSync(resolve("js/components/HtmlComponent.ts"), "utf8");
    const serializerSource = readFileSync(resolve("../html-form-parser/src/anvil/html_form/serializer.cljc"), "utf8");

    const tsMatch = htmlComponentSource.match(/const APPENDABLE_CONTAINER_TAGS = new Set\(\[([^\]]+)\]\);/);
    const cljcMatch = serializerSource.match(/\(def \^:private appendable-container-tags\s+#\{([^}]+)\}\)/);
    expect(tsMatch).toBeTruthy();
    expect(cljcMatch).toBeTruthy();

    const extractQuoted = (raw: string) =>
        Array.from(raw.matchAll(/"([a-z0-9-]+)"/g), (match) => match[1]).sort();

    expect(extractQuoted(tsMatch![1])).toEqual(extractQuoted(cljcMatch![1]));
});
