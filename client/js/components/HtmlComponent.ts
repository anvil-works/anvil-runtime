import {
    buildNativeClass,
    chainOrSuspend,
    checkString,
    isTrue,
    promiseToSuspension,
    proxy,
    pyCallOrSuspend,
    pyCallable,
    pyEval,
    pyFalse,
    pyMappingProxy,
    pyNone,
    pyObject,
    pyStr,
    pySuper,
    pyTrue,
    pyTypeError,
    pyValueError,
    suspensionToPromise,
    toJs,
    toPy,
    typeName,
} from "@Sk";
import PyDefUtils from "PyDefUtils";
import {
    SanitizedScript,
    loadScripts as loadSanitizedScripts,
    sanitizeScripts,
    setInnerHTMLWithWrapping,
} from "@runtime/html-form/dom-utils";
import { Attrs, Classes, Style } from "@runtime/modules/_anvil/html-styling";
import { DropModeFlags } from "@runtime/runner/python-objects";
import { designerApi } from "../runner/component-designer-api";
import { setElementVisibility } from "../runner/components-in-js/public-api/property-utils";
import { ACTIVE_CARRIER_ATTRS } from "../runner/designer-dom-attributes";
import type { FormTemplate } from "../runner/forms";
import { addFormTemplateNamedDomNodeSource, isTemplateForm } from "../runner/forms";
import {
    funcFastCall,
    initNativeSubclass,
    iterKws,
    kwsToObj,
    s_add_component,
    s_remove_from_parent,
    s_x_anvil_classic_hide,
    s_x_anvil_classic_show,
    s_x_anvil_dom_node_changed,
    s_x_anvil_page_added,
} from "../runner/py-util";
import type { AnvilHookSpec, DropZone, DropZonePartingTargets, DroppingSpecification } from "./Component";
import {
    Component,
    IGNORE_PROPERTY_EXCEPTIONS_KW,
    getListenerCallbacks,
    notifyVisibilityChange,
    raiseEventOrSuspend,
} from "./Component";
import type { ContainerConstructor } from "./Container";
import { Container } from "./Container";
import { COMPONENT_ROOT_ATTR } from "./component-dom";

interface HtmlComponentDropzone {
    start: Comment;
    end: Comment;
}

interface HtmlComponentState {
    _rootElement: HTMLElement | null;
    _activeElement: HTMLElement | null;
    html: string;
    classes: Classes;
    style: Style;
    attrs: Attrs;
    designerStyleOverride?: string | null;
    visible: boolean;
    dropzones: Map<string, HtmlComponentDropzone>;
    namedDomNodes: Map<string, Element>;
    namedDomNodesProxy: pyMappingProxy;
    componentTargets: WeakMap<pyObject, string | null>;
    eventBindings: { element: Element; eventName: string; handler: string }[];
    boundEventListeners: { element: Element; eventName: string; listener: (event: Event) => void }[];
    constructorPropertyValues: Record<string, pyObject | undefined>;
    yamlHost: FormTemplate | null;
    yamlHostRemovalRegistered: boolean;
    pendingScripts: SanitizedScript[];
    componentName?: string;
    _ensureRootElement(): HTMLElement;
    rootElement: HTMLElement;
    activeElement: HTMLElement;
    resetActiveElement(): void;
}

export interface HtmlComponent extends Container {
    _HtmlComponent?: HtmlComponentState;
    anvil$hookSpec: AnvilHookSpec<HtmlComponent>;
}

export interface HtmlComponentConstructor extends ContainerConstructor {
    new (): HtmlComponent;
}

const ANVIL_DOM_NODE_ATTR = "anvil:dom-node";
const ANVIL_DESIGNER_EDITABLE_TEXT_ATTR = "anvil:designer-editable-text";
const SPECIAL_ELEMENTS_SELECTOR = `anvil-dropzone,[${CSS.escape(ANVIL_DOM_NODE_ATTR)}],script`;
const ANVIL_ON_DOM_ATTR = "anvil:on-dom:";
const DEFAULT_DROPZONE_NAME = "default";
const INTERNAL_DROPZONE_NAME_PREFIX = "$";
const CONSTRUCTOR_PROPERTY_NAMES = ["html", "classes", "style", "attrs", "visible", "tag"] as const;
const CONSTRUCTOR_PROPERTY_NAME_SET = new Set<string>(CONSTRUCTOR_PROPERTY_NAMES);
const hasOwnProperty = Object.prototype.hasOwnProperty;

function normalizeDropzoneTarget(target: string | null | undefined): string {
    return target || DEFAULT_DROPZONE_NAME;
}

function storedDropzoneTarget(target: string | null | undefined): string | null {
    const normalized = normalizeDropzoneTarget(target);
    return normalized === DEFAULT_DROPZONE_NAME ? null : normalized;
}

function dropzoneTargetsMatch(componentTarget: string | null | undefined, dropzoneName: string | null | undefined) {
    return normalizeDropzoneTarget(componentTarget) === normalizeDropzoneTarget(dropzoneName);
}

const ensureState = (instance: HtmlComponent): HtmlComponentState => {
    if (!instance._HtmlComponent) {
        const namedDomNodes = new Map<string, Element>();
        const classes = new Classes(pyNone);
        const style = new Style(pyNone, () => {
            const state = instance._HtmlComponent;
            if (ANVIL_IN_DESIGNER && state) {
                state.designerStyleOverride = undefined;
            }
        });
        const attrs = new Attrs(pyNone);
        instance._HtmlComponent = {
            _rootElement: null,
            _activeElement: null,
            html: "",
            classes,
            style,
            attrs,
            designerStyleOverride: undefined,
            visible: true,
            dropzones: new Map(),
            namedDomNodes,
            namedDomNodesProxy: new pyMappingProxy(proxy(namedDomNodes)),
            componentTargets: new WeakMap(),
            eventBindings: [],
            boundEventListeners: [],
            constructorPropertyValues: {},
            yamlHost: null,
            yamlHostRemovalRegistered: false,
            pendingScripts: [],
            componentName: undefined,
            _ensureRootElement() {
                if (!this._rootElement) {
                    const root = document.createElement("div");
                    setElementVisibility(root, this.visible);
                    this._rootElement = root;
                    this.classes.$setElement(root);
                    this.style.$setElement(root);
                    this.attrs.$setElement(root);
                }
                return this._rootElement!;
            },
            get rootElement() {
                return this._rootElement || this._ensureRootElement();
            },
            set rootElement(v: HTMLElement) {
                this._rootElement = v;
            },
            get activeElement() {
                return this._activeElement || this.rootElement;
            },
            set activeElement(v: HTMLElement) {
                this._activeElement = v;
            },
            resetActiveElement() {
                this._activeElement = null;
            },
        };
    }
    return instance._HtmlComponent;
};

export const registerHtmlComponentNamedDomNode = (instance: HtmlComponent, name: string, element: Element) => {
    const state = ensureState(instance);
    state.namedDomNodes.set(name, element);
};

export const unregisterHtmlComponentNamedDomNode = (instance: HtmlComponent, name: string, element: Element) => {
    const state = ensureState(instance);
    const existing = state.namedDomNodes.get(name);
    if (existing === element) {
        state.namedDomNodes.delete(name);
    }
};

export const getHtmlComponentForComponent = (instance: HtmlComponent): HtmlComponent => instance;

const getHtmlString = (value: pyObject | undefined) => {
    if (!value) {
        return "";
    }
    if (checkString(value)) {
        return value.toString();
    }
    return value.toString();
};

const getDesignerStyleOverride = (value: pyObject | undefined): string | null | undefined => {
    if (!ANVIL_IN_DESIGNER) {
        return undefined;
    }
    if (value === undefined || value === pyNone) {
        return null;
    }
    if (checkString(value)) {
        return value.toString();
    }
    return undefined;
};

const getActiveHtmlElementTextShape = (state: HtmlComponentState) => {
    if (state.activeElement === state.rootElement) {
        return { simple: false, nonEmpty: false };
    }

    const childNodes = state.activeElement.childNodes;
    if (childNodes.length === 0) {
        return { simple: true, nonEmpty: false };
    }
    if (childNodes.length === 1 && childNodes[0].nodeType === Node.TEXT_NODE) {
        return { simple: true, nonEmpty: !!childNodes[0].nodeValue?.trim() };
    }
    return { simple: false, nonEmpty: false };
};

const canInlineEditActiveHtmlElementText = (state: HtmlComponentState): boolean => {
    const textShape = getActiveHtmlElementTextShape(state);
    return (
        textShape.simple && (textShape.nonEmpty || state.activeElement.hasAttribute(ANVIL_DESIGNER_EDITABLE_TEXT_ATTR))
    );
};

const serializeDesignerHtmlElement = (element: HTMLElement): string => {
    const clone = element.cloneNode(true) as HTMLElement;
    clone.removeAttribute(COMPONENT_ROOT_ATTR);
    Object.values(ACTIVE_CARRIER_ATTRS).forEach((attribute) => clone.removeAttribute(attribute));
    const text = clone.innerText;
    const textContent = clone.textContent;
    clone.textContent = textContent;
    if (text.trim()) {
        clone.removeAttribute(ANVIL_DESIGNER_EDITABLE_TEXT_ATTR);
    } else {
        clone.setAttribute(ANVIL_DESIGNER_EDITABLE_TEXT_ATTR, "");
    }
    return clone.outerHTML;
};

const clearManagedRootStyling = (state: HtmlComponentState, element: HTMLElement) => {
    if (state.classes._element === element) {
        state.classes.$setTokens([]);
        state.classes.$setElement(null);
    }
    if (state.style._element === element) {
        state.style.$setEntries(new Map());
        state.style.$setElement(null);
    }
    if (state.attrs._element === element) {
        state.attrs.$setEntries(new Map());
        state.attrs.$setElement(null);
    }
};

const hydrateRootStyling = (state: HtmlComponentState, element: HTMLElement) => {
    if (element === state.rootElement) {
        state.classes.$setElement(element);
        state.style.$setElement(element);
        state.attrs.$setElement(element);
        state.classes.$setTokens([]);
        state.style.$setEntries(new Map());
        state.attrs.$setEntries(new Map());
        return;
    }

    state.classes.$setElement(element, true);
    state.style.$setElement(element, true);
    state.attrs.$setElement(element, true);
};

const removeBoundEventListeners = (state: HtmlComponentState) => {
    state.boundEventListeners.forEach(({ element, eventName, listener }) => {
        element.removeEventListener(eventName, listener);
    });
    state.boundEventListeners.length = 0;
};

const loadPendingScriptsIfMounted = (instance: HtmlComponent) => {
    const state = ensureState(instance);
    if (!state.pendingScripts.length) {
        return pyNone;
    }

    if (!instance._Component.pageState.currentlyMounted) {
        return pyNone;
    }

    const scripts = state.pendingScripts;
    state.pendingScripts = [];

    const promise = loadSanitizedScripts(scripts);
    if (!promise) {
        return pyNone;
    }
    return promiseToSuspension(promise);
};

const applyEventBindings = (instance: HtmlComponent) => {
    const state = ensureState(instance);
    removeBoundEventListeners(state);

    state.eventBindings.forEach(({ element, eventName, handler }) => {
        const listener = (domEvent: Event) => {
            suspensionToPromise(() => {
                if (!state.yamlHost) {
                    return pyNone;
                }
                return chainOrSuspend(pyEval(handler, { self: state.yamlHost }), (pyHandler) => {
                    return pyCallOrSuspend(pyHandler, [toPy(domEvent)]);
                });
            });
        };
        element.addEventListener(eventName, listener);
        state.boundEventListeners.push({ element, eventName, listener });
    });
};

// Helper to check if a node should be ignored when determining the single child element
// (e.g., comment nodes and whitespace-only text nodes)
const isIgnorableNode = (node: Node): boolean => {
    if (node.nodeType === Node.COMMENT_NODE) {
        return true;
    }
    if (node.nodeType === Node.TEXT_NODE) {
        return !node.textContent || node.textContent.trim() === "";
    }
    return false;
};

const renderHtml = (instance: HtmlComponent) => {
    const state = ensureState(instance);
    const rootElement = state.rootElement;
    const previousVisibleNode = state.activeElement;
    const previousVisibleNodeParent = previousVisibleNode.parentNode;

    clearManagedRootStyling(state, previousVisibleNode);

    removeBoundEventListeners(state);

    state.dropzones.clear();
    state.namedDomNodes.clear();
    state.resetActiveElement();
    state.eventBindings.length = 0;

    const parser = document.createElement("div");
    setInnerHTMLWithWrapping(parser, state.html);

    // Choose the root before lowering dropzones to comments. A top-level dropzone
    // is content outside any other root element, even when it is currently empty.
    const meaningfulNodes = Array.from(parser.childNodes).filter((node) => !isIgnorableNode(node));
    if (
        meaningfulNodes.length === 1 &&
        meaningfulNodes[0].nodeType === Node.ELEMENT_NODE &&
        (meaningfulNodes[0] as Element).tagName !== "ANVIL-DROPZONE"
    ) {
        state.activeElement = meaningfulNodes[0] as HTMLElement;
    }

    const specialElements = parser.querySelectorAll(SPECIAL_ELEMENTS_SELECTOR);
    const scriptElements: HTMLScriptElement[] = [];
    specialElements.forEach((node) => {
        // Only HTML scripts are replayed. SVG scripts intentionally remain inert;
        // supporting them requires namespace-aware creation and href handling in the loader.
        if (node.tagName === "SCRIPT") {
            scriptElements.push(node as HTMLScriptElement);
            return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return;
        }
        if (node.tagName === "ANVIL-DROPZONE") {
            const name = node.getAttribute("name");
            const start = document.createComment(`anvil-dropzone ${name ?? ""}`);
            const end = document.createComment("/anvil-dropzone");
            // Keep the insertion boundaries without adding elements to the authored
            // hierarchy. Empty zones and zones containing static HTML remain targets.
            node.replaceWith(start, ...node.childNodes, end);
            if (name) {
                state.dropzones.set(name, { start, end });
            }
            return;
        }
        if (node.hasAttribute(ANVIL_DOM_NODE_ATTR)) {
            const name = node.getAttribute(ANVIL_DOM_NODE_ATTR);
            if (name) {
                state.namedDomNodes.set(name, node);
            }

            // Check for anvil-on:* event bindings on named elements
            for (const attr of node.attributes) {
                if (attr.name.startsWith(ANVIL_ON_DOM_ATTR)) {
                    const eventName = attr.name.substring(13);
                    state.eventBindings.push({
                        element: node,
                        eventName,
                        handler: attr.value,
                    });
                }
            }
        }
    });

    rootElement.replaceChildren(...parser.childNodes);

    const visibleNode = state.activeElement;
    hydrateRootStyling(state, visibleNode);

    let shouldNotify = false;
    if (previousVisibleNode !== visibleNode) {
        previousVisibleNodeParent && previousVisibleNode.replaceWith(visibleNode);
        setElementVisibility(visibleNode, state.visible);
        setElementVisibility(previousVisibleNode, true);
        shouldNotify = true;
    }

    state.pendingScripts = sanitizeScripts(scriptElements);
    applyEventBindings(instance);
    // No need to re-register: the source map is already registered and updates automatically
    if (shouldNotify) {
        return raiseEventOrSuspend(instance, s_x_anvil_dom_node_changed);
    }
};

export const HtmlComponent: HtmlComponentConstructor = buildNativeClass("anvil.HtmlComponent", {
    constructor: function HtmlComponent(this: HtmlComponent) {},
    base: Container,
    slots: {
        tp$new(args, kws) {
            const self = Container.prototype.tp$new.call(this, args, kws) as HtmlComponent;
            const state = ensureState(self);
            const showHandler = funcFastCall(() => {
                const cbs = getListenerCallbacks(self, "show");
                if (cbs.length) {
                    return chainOrSuspend(null, ...cbs);
                }
                return pyNone;
            });
            const hideHandler = PyDefUtils.funcFastCall(() => {
                const cbs = getListenerCallbacks(self, "hide");
                if (cbs.length) {
                    return chainOrSuspend(null, ...cbs);
                }
                return pyNone;
            });
            const pageAddedHandler = PyDefUtils.funcFastCall(() => loadPendingScriptsIfMounted(self));
            self._Component.eventHandlers[s_x_anvil_classic_show.toString()] = [showHandler];
            self._Component.eventHandlers[s_x_anvil_classic_hide.toString()] = [hideHandler];
            self._Component.eventHandlers[s_x_anvil_page_added.toString()] = [pageAddedHandler];
            const kwsObj = kwsToObj(kws);
            state.constructorPropertyValues = {};
            for (const key of CONSTRUCTOR_PROPERTY_NAMES) {
                const value = kwsObj[key];
                state.constructorPropertyValues[key] = value;
                if (value !== undefined) {
                    self.tp$setattr(new pyStr(key), value);
                }
            }

            return self;
        },
        tp$init(args, kws) {
            if (args.length) {
                throw new pyTypeError("Component constructor takes keyword arguments only");
            }
            if (ANVIL_IN_DESIGNER) {
                return;
            }

            let ignorePropertyExceptions = false;
            const badKwargs: string[] = [];
            const chainFns: Array<() => pyObject | void> = [];
            const constructorKwValues: Record<string, pyObject | undefined> = {};

            for (const [propName, propVal] of iterKws(kws)) {
                if (propName === IGNORE_PROPERTY_EXCEPTIONS_KW) {
                    ignorePropertyExceptions = true;
                } else if (!CONSTRUCTOR_PROPERTY_NAME_SET.has(propName)) {
                    badKwargs.push(propName);
                } else {
                    constructorKwValues[propName] = propVal;
                }
            }

            if (!ignorePropertyExceptions && badKwargs.length) {
                throw new pyTypeError(
                    `${typeName(this)} got unexpected keyword argument(s): ${badKwargs.map((x) => `'${x}'`).join(", ")}`
                );
            }

            // Constructor kwargs should behave like setting these properties in order:
            // html first, then classes/style so walk the kws in that order.
            for (const propName of CONSTRUCTOR_PROPERTY_NAMES) {
                if (!hasOwnProperty.call(constructorKwValues, propName)) {
                    continue;
                }
                const propVal = constructorKwValues[propName];
                chainFns.push(() => this.tp$setattr(new pyStr(propName), propVal));
            }

            if (chainFns.length) {
                return chainOrSuspend(null, ...chainFns, () => undefined);
            }
        },
    },
    proto: {
        anvil$hookSpec: {
            setupDom(this: HtmlComponent) {
                const state = ensureState(this);
                return state.activeElement;
            },
            getDomElement(this: HtmlComponent) {
                const state = ensureState(this);
                return state.activeElement;
            },
            getEvents() {
                return [{ name: "show" }, { name: "hide" }];
            },
            getInteractions(this: HtmlComponent) {
                if (!ANVIL_IN_DESIGNER) {
                    return [];
                }
                const state = ensureState(this);
                if ((this._Container.components ?? []).length || !canInlineEditActiveHtmlElementText(state)) {
                    return [];
                }
                return [
                    {
                        type: "whole_component",
                        title: "Edit text",
                        icon: "edit",
                        callbacks: {
                            execute: () => {
                                designerApi.startInlineEditing(
                                    this,
                                    { name: "html", multiline: true },
                                    state.activeElement,
                                    {
                                        getPropertyValue: serializeDesignerHtmlElement,
                                    }
                                );
                            },
                        },
                        default: true,
                    },
                ];
            },
            getProperties() {
                return [
                    /*!componentProp(HtmlComponent)!1*/ {
                        name: "visible",
                        type: "boolean",
                        defaultValue: pyTrue,
                        group: "appearance",
                        description: "Should this component be displayed?",
                        designerHint: "visible",
                    },
                    /*!componentProp(HtmlComponent)!1*/ {
                        name: "tag",
                        type: "object",
                        defaultValue: null,
                        group: "user data",
                        description: "Use this property to store any extra information about this component",
                    },
                    /*!componentProp(HtmlComponent)!1*/ {
                        name: "html",
                        type: "html",
                        defaultValue: new pyStr(""),
                        description: "The HTML from which this component is defined.",
                        important: true,
                    },
                    /*!componentProp(HtmlComponent)!1*/ {
                        name: "classes",
                        type: "classes",
                        defaultValue: null,
                        group: "appearance",
                        pyType: "anvil.Classes instance",
                        description: "The class names applied to this HtmlComponent's root element.",
                    },
                    /*!componentProp(HtmlComponent)!1*/ {
                        name: "style",
                        type: "style",
                        defaultValue: null,
                        group: "appearance",
                        pyType: "anvil.Style instance",
                        description: "The inline styles applied to this HtmlComponent's root element.",
                    },
                    /*!componentProp(HtmlComponent)!1*/ {
                        name: "attrs",
                        type: "attrs",
                        defaultValue: null,
                        group: "appearance",
                        hidden: true,
                        pyType: "anvil.Attrs instance",
                        description: "The HTML attributes applied to this HtmlComponent's root element.",
                    },
                ];
            },
            getContainerDesignInfo() {
                return {
                    layoutPropertyDescriptions: [{ name: "dropzone", type: "string", hidden: true }],
                };
            },
            getPropertyValueOverrides(this: HtmlComponent) {
                const state = ensureState(this);
                return state.designerStyleOverride === undefined ? {} : { style: state.designerStyleOverride };
            },
            enableDropMode(this: HtmlComponent, dropping: DroppingSpecification, flags?: DropModeFlags) {
                if (!ANVIL_IN_DESIGNER) return [];
                return designerEnableDropMode(this, dropping, flags);
            },
            disableDropMode() {
                // Virtual dropzones are never mounted in the live DOM, so no DOM cleanup is needed.
            },
        },
        anvilComponent$registerWithForm(pyForm) {
            const self = this as HtmlComponent;
            const state = ensureState(self);
            if (!isTemplateForm(pyForm)) {
                return;
            }
            if (state.yamlHost) {
                // we might be a sub form of another yaml form, so we don't do anything here
                return;
            }
            state.yamlHost = pyForm;
            applyEventBindings(self);
            addFormTemplateNamedDomNodeSource(pyForm, state.namedDomNodes);
        },
    },
    getsets: {
        html: {
            $get() {
                return new pyStr(ensureState(this).html);
            },
            $set(value?: pyObject) {
                const state = ensureState(this);
                const htmlString = getHtmlString(value);
                const existingComponents = (this._Container.components ?? []).slice();
                const placements = existingComponents.map((component) => ({
                    component,
                    dropzoneName: state.componentTargets.get(component) ?? null,
                }));

                const removalFns = existingComponents.map((component) => {
                    const removeFn = component.tp$getattr<pyCallable>(s_remove_from_parent);
                    return () => pyCallOrSuspend(removeFn, []);
                });

                const addComponentMethod = this.tp$getattr<pyCallable>(s_add_component);

                const reattachFns = placements.map(({ component, dropzoneName }) => () => {
                    const kwArgs = dropzoneName !== null ? ["dropzone", new pyStr(dropzoneName)] : [];
                    return pyCallOrSuspend(addComponentMethod, [component], kwArgs);
                });

                return chainOrSuspend(
                    pyNone,
                    ...removalFns,
                    () => {
                        state.html = htmlString;
                        state.designerStyleOverride = undefined;
                        state.componentTargets = new WeakMap();
                        return renderHtml(this);
                    },
                    ...reattachFns,
                    () => loadPendingScriptsIfMounted(this)
                );
            },
        },
        dom_nodes: {
            $get() {
                const state = ensureState(this);
                return state.namedDomNodesProxy;
            },
        },
        classes: {
            $get() {
                return ensureState(this).classes;
            },
            $set(value?: pyObject) {
                const state = ensureState(this);
                state.classes.$setElement(state.activeElement);
                state.classes.$replace(value ?? pyNone);
            },
        },
        style: {
            $get() {
                return ensureState(this).style;
            },
            $set(value?: pyObject) {
                const state = ensureState(this);
                const designerStyleOverride = getDesignerStyleOverride(value);
                state.style.$setElement(state.activeElement);
                state.style.$replace(value ?? pyNone);
                state.designerStyleOverride = designerStyleOverride;
            },
        },
        attrs: {
            $get() {
                return ensureState(this).attrs;
            },
            $set(value?: pyObject) {
                const state = ensureState(this);
                state.attrs.$setElement(state.activeElement);
                state.attrs.$replace(value ?? pyNone);
            },
        },
        visible: {
            $get() {
                return ensureState(this).visible ? pyTrue : pyFalse;
            },
            $set(value?: pyObject) {
                const instance = this;
                const visible = value === undefined ? true : isTrue(value);
                const state = ensureState(instance);
                if (state.visible === visible) {
                    return;
                }
                state.visible = visible;
                const dom = state.activeElement;
                setElementVisibility(dom, visible);
                return notifyVisibilityChange(instance, visible);
            },
        },
    },
    methods: {
        add_component: {
            $meth(args, kws) {
                if (!args?.length) {
                    throw new pyValueError("HtmlComponent.add_component(): missing component argument");
                }
                const component = args[0] as Component;
                const layoutProps = kwsToObj(kws);
                const dropzoneNamePy = layoutProps["dropzone"];
                let dropzoneKey = normalizeDropzoneTarget(toJs(dropzoneNamePy)?.toString());
                const index = layoutProps["index"] ?? pyNone;
                const state = ensureState(this);
                let dropzone = state.dropzones.get(dropzoneKey);
                if (!dropzone && dropzoneKey !== DEFAULT_DROPZONE_NAME) {
                    dropzoneKey = DEFAULT_DROPZONE_NAME;
                    dropzone = state.dropzones.get(dropzoneKey);
                }
                const storedDropzoneKey = storedDropzoneTarget(dropzoneKey);
                const targetElement = dropzone?.end.parentElement ?? state.activeElement;

                if (!targetElement) {
                    throw new pyValueError("HtmlComponent root element is not initialised");
                }

                return chainOrSuspend(component.anvil$hooks.setupDom(), (domElement: Element) => {
                    const superAddComponent = new pySuper(HtmlComponent, this).tp$getattr(s_add_component);
                    if (!superAddComponent) {
                        throw new pyValueError("HtmlComponent.add_component(): base implementation missing");
                    }
                    return chainOrSuspend(pyCallOrSuspend(superAddComponent, args, ["index", index]), (result) => {
                        state.componentTargets.set(component, storedDropzoneKey);
                        const components = this._Container.components ?? [];
                        const componentIndex = components.indexOf(component);
                        // Maintain DOM order when callers supply index= or reorder components.
                        // Find the next component in this dropzone and insert before its DOM node so
                        // the fragment reflects the container's logical ordering.
                        let insertBefore: Node | null = dropzone?.end ?? null;
                        for (let i = componentIndex + 1; i < components.length; i++) {
                            const other = components[i];
                            if (dropzoneTargetsMatch(state.componentTargets.get(other), storedDropzoneKey)) {
                                const otherDom = other.anvil$hooks?.domElement;
                                if (otherDom?.nodeType === Node.ELEMENT_NODE) {
                                    insertBefore = otherDom;
                                    break;
                                }
                            }
                        }
                        targetElement.insertBefore(domElement, insertBefore);
                        component.anvilComponent$onRemove(() => {
                            state.componentTargets.delete(component);
                        });
                        return result ?? pyNone;
                    });
                });
            },
            $flags: { FastCall: true },
        },
        // clear - just clears all components, no dropzone specific support
    },
    flags: {
        sk$klass: true,
    },
});

initNativeSubclass(HtmlComponent);

// ******************************************************** Designer helpers ********************************************************

// Phrasing, interactive, void, media, and table-structural elements should not
// advertise parser-generated dropzones unless they already hold a non-HTML Anvil
// component or an explicit user-authored <anvil-dropzone>. A denylist is used here
// so custom elements (e.g. <my-card>) and less common layout containers remain droppable.
const NON_DROPPABLE_HTML_TAGS = new Set([
    "a",
    "abbr",
    "area",
    "audio",
    "b",
    "bdi",
    "bdo",
    "br",
    "button",
    "canvas",
    "cite",
    "code",
    "col",
    "colgroup",
    "data",
    "datalist",
    "dfn",
    "dt",
    "em",
    "embed",
    "figcaption",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "i",
    "iframe",
    "img",
    "input",
    "kbd",
    "label",
    "legend",
    "map",
    "mark",
    "meter",
    "noscript",
    "object",
    "optgroup",
    "option",
    "output",
    "p",
    "picture",
    "pre",
    "progress",
    "q",
    "rp",
    "rt",
    "ruby",
    "s",
    "samp",
    "script",
    "select",
    "small",
    "source",
    "span",
    "strong",
    "style",
    "sub",
    "summary",
    "sup",
    "svg",
    "table",
    "tbody",
    "template",
    "textarea",
    "tfoot",
    "thead",
    "time",
    "tr",
    "track",
    "u",
    "var",
    "video",
    "wbr",
]);

// Block/landmark/list containers whose implicit default dropzone lives inside
// the element (used both for empty/leaf promoted containers and to decide whether
// a single-root active YAML carrier draws its implicit dropzone inside vs below).
// Keep in sync with `appendable-container-tags` in
// runtime/html-form-parser/src/anvil/html_form/serializer.cljc.
const APPENDABLE_CONTAINER_TAGS = new Set([
    "article",
    "aside",
    "blockquote",
    "dd",
    "details",
    "div",
    "dl",
    "fieldset",
    "figure",
    "footer",
    "form",
    "header",
    "hgroup",
    "li",
    "main",
    "menu",
    "nav",
    "ol",
    "search",
    "section",
    "ul",
]);

const MIN_IMPLICIT_CONTAINER_WIDTH = 32;
const MIN_VIRTUAL_LINE_LENGTH = 12;
const SIBLING_OVERLAP_RATIO = 0.25;
const SIBLING_ADJACENCY_TOLERANCE_PX = 4;

type LayoutNodeFlow = "inline" | "block" | undefined;

interface HtmlComponentDropZoneSizingContext {
    computedStyles: WeakMap<Element, CSSStyleDeclaration>;
    layoutContainers: WeakMap<HTMLElement, HTMLElement | null>;
    layoutFlows: WeakMap<Node, LayoutNodeFlow>;
}

const createSizingContext = (): HtmlComponentDropZoneSizingContext => ({
    computedStyles: new WeakMap(),
    layoutContainers: new WeakMap(),
    layoutFlows: new WeakMap(),
});

const displayTokens = (display: string) => new Set(display.split(/\s+/).filter(Boolean));

const getCachedComputedStyle = (element: Element, context?: HtmlComponentDropZoneSizingContext) => {
    if (!context) {
        return getComputedStyle(element);
    }
    let style = context.computedStyles.get(element);
    if (!style) {
        style = getComputedStyle(element);
        context.computedStyles.set(element, style);
    }
    return style;
};

const isIgnorableLayoutNode = (node: Node | null) =>
    !!node &&
    (node.nodeType === Node.COMMENT_NODE || (node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === ""));

const inlineDisplays = new Set(["inline", "inline-block", "inline-flex", "inline-grid", "inline-table", "ruby"]);

const layoutNodeFlow = (node: Node | null, context?: HtmlComponentDropZoneSizingContext): LayoutNodeFlow => {
    if (node && context?.layoutFlows.has(node)) {
        return context.layoutFlows.get(node);
    }

    let flow: LayoutNodeFlow;
    if (node?.nodeType === Node.TEXT_NODE) {
        flow = node.textContent?.trim() ? "inline" : undefined;
    } else if (!(node instanceof Element)) {
        flow = undefined;
    } else {
        const display = getCachedComputedStyle(node, context).display;
        const tokens = displayTokens(display);
        if (tokens.has("none") || tokens.has("contents")) {
            flow = undefined;
        } else {
            flow = inlineDisplays.has(display) || tokens.has("inline") ? "inline" : "block";
        }
    }

    if (node && context) {
        context.layoutFlows.set(node, flow);
    }
    return flow;
};

const getEffectiveLayoutContainer = (element: HTMLElement, context?: HtmlComponentDropZoneSizingContext) => {
    if (context?.layoutContainers.has(element)) {
        return context.layoutContainers.get(element);
    }

    let container: HTMLElement | null = element;
    while (container && getCachedComputedStyle(container, context).display === "contents") {
        container = container.parentElement;
    }

    context?.layoutContainers.set(element, container);
    return container;
};

const isOutOfFlowOrHidden = (element: Element, context?: HtmlComponentDropZoneSizingContext) => {
    const style = getCachedComputedStyle(element, context);
    return (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.position === "absolute" ||
        style.position === "fixed"
    );
};

const getVisualNodeRect = (node: Node, context?: HtmlComponentDropZoneSizingContext): DOMRect | null => {
    if (node instanceof Element) {
        if (isOutOfFlowOrHidden(node, context)) {
            return null;
        }
        if (getCachedComputedStyle(node, context).display === "contents") {
            let minLeft = Infinity;
            let minTop = Infinity;
            let maxRight = -Infinity;
            let maxBottom = -Infinity;
            for (const child of Array.from(node.childNodes)) {
                const childRect = getVisualNodeRect(child, context);
                if (childRect) {
                    minLeft = Math.min(minLeft, childRect.left);
                    minTop = Math.min(minTop, childRect.top);
                    maxRight = Math.max(maxRight, childRect.right);
                    maxBottom = Math.max(maxBottom, childRect.bottom);
                }
            }
            return minLeft < Infinity
                ? new DOMRect(minLeft, minTop, Math.max(0, maxRight - minLeft), Math.max(0, maxBottom - minTop))
                : null;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 || rect.height > 0 ? rect : null;
    }
    if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        const rect = range.getBoundingClientRect();
        return rect.width > 0 || rect.height > 0 ? rect : null;
    }
    return null;
};

const findVisualSibling = (
    parent: HTMLElement,
    referenceNode: ChildNode | null,
    direction: "previous" | "next",
    context?: HtmlComponentDropZoneSizingContext
): { node: ChildNode; rect: DOMRect } | null => {
    let current: ChildNode | null =
        direction === "previous" ? (referenceNode ? referenceNode.previousSibling : parent.lastChild) : referenceNode;
    while (current) {
        if (!isIgnorableLayoutNode(current)) {
            const rect = getVisualNodeRect(current, context);
            if (rect) {
                return { node: current, rect };
            }
        }
        current = direction === "previous" ? current.previousSibling : current.nextSibling;
    }
    return null;
};

const getContainerFlowAxis = (
    layoutParent: HTMLElement,
    neighbourNode: Node | null,
    context?: HtmlComponentDropZoneSizingContext
): { axis: "horizontal" | "vertical"; reverse: boolean } => {
    const style = getCachedComputedStyle(layoutParent, context);
    const display = displayTokens(style.display);
    const isRtl = style.direction === "rtl";

    if (display.has("flex") || display.has("inline-flex")) {
        const flexDirection = style.flexDirection || "row";
        if (flexDirection === "row" || flexDirection === "row-reverse") {
            const reversed = flexDirection === "row-reverse";
            return { axis: "horizontal", reverse: isRtl ? !reversed : reversed };
        }
        return { axis: "vertical", reverse: flexDirection === "column-reverse" };
    }

    if (display.has("grid") || display.has("inline-grid")) {
        // Strip named grid lines (e.g. "[main-start]") before counting resolved column tracks.
        const columns = style.gridTemplateColumns.replace(/\[[^\]]*\]/g, "").trim();
        const trackCount = columns && columns !== "none" ? columns.split(/\s+/).length : 1;
        return { axis: trackCount > 1 ? "horizontal" : "vertical", reverse: isRtl && trackCount > 1 };
    }

    if (display.has("inline") || display.has("ruby") || layoutNodeFlow(neighbourNode, context) === "inline") {
        return { axis: "horizontal", reverse: isRtl };
    }

    return { axis: "vertical", reverse: false };
};

const getContentBox = (element: HTMLElement, context?: HtmlComponentDropZoneSizingContext): DOMRect => {
    const rect = element.getBoundingClientRect();
    const style = getCachedComputedStyle(element, context);
    const padLeft = (parseFloat(style.borderLeftWidth) || 0) + (parseFloat(style.paddingLeft) || 0);
    const padRight = (parseFloat(style.borderRightWidth) || 0) + (parseFloat(style.paddingRight) || 0);
    const padTop = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.paddingTop) || 0);
    const padBottom = (parseFloat(style.borderBottomWidth) || 0) + (parseFloat(style.paddingBottom) || 0);
    const width = Math.max(0, rect.width - padLeft - padRight);
    const height = Math.max(0, rect.height - padTop - padBottom);
    return new DOMRect(rect.left + padLeft, rect.top + padTop, width, height);
};

interface SiblingArrangement {
    axis: "x" | "y";
    prevBeforeNext: boolean;
    gapPx: number;
}

/**
 * Classify whether two neighbouring visual rects sit side-by-side (x) or stacked (y).
 * Returns null when the pair neither overlaps vertically nor horizontally (e.g. a CSS Grid
 * or wrapped-flex row break between opposite-corner items).
 */
const classifySiblingPair = (prevRect: DOMRect, nextRect: DOMRect): SiblingArrangement | null => {
    const verticalOverlap = Math.min(prevRect.bottom, nextRect.bottom) - Math.max(prevRect.top, nextRect.top);
    const minHeight = Math.min(prevRect.height, nextRect.height);
    const leftToRight = prevRect.right <= nextRect.left + SIBLING_ADJACENCY_TOLERANCE_PX;
    const rightToLeft = nextRect.right <= prevRect.left + SIBLING_ADJACENCY_TOLERANCE_PX;
    if (minHeight > 0 && verticalOverlap > minHeight * SIBLING_OVERLAP_RATIO && (leftToRight || rightToLeft)) {
        return {
            axis: "x",
            prevBeforeNext: leftToRight,
            gapPx: leftToRight ? nextRect.left - prevRect.right : prevRect.left - nextRect.right,
        };
    }
    const horizontalOverlap = Math.min(prevRect.right, nextRect.right) - Math.max(prevRect.left, nextRect.left);
    const minWidth = Math.min(prevRect.width, nextRect.width);
    const topToBottom = prevRect.bottom <= nextRect.top + SIBLING_ADJACENCY_TOLERANCE_PX;
    const bottomToTop = nextRect.bottom <= prevRect.top + SIBLING_ADJACENCY_TOLERANCE_PX;
    if (minWidth > 0 && horizontalOverlap > minWidth * SIBLING_OVERLAP_RATIO && (topToBottom || bottomToTop)) {
        return {
            axis: "y",
            prevBeforeNext: topToBottom,
            gapPx: topToBottom ? nextRect.top - prevRect.bottom : prevRect.top - nextRect.bottom,
        };
    }
    return null;
};

const computeVirtualDropZoneRect = (
    parent: HTMLElement,
    referenceNode: ChildNode | null,
    context?: HtmlComponentDropZoneSizingContext
): DOMRect => {
    if (!parent.isConnected) {
        return new DOMRect(0, 0, 0, 0);
    }
    const sizingCtx = context ?? createSizingContext();
    const parentStyle = getCachedComputedStyle(parent, sizingCtx);
    if (parentStyle.display === "none" || parentStyle.visibility === "hidden") {
        return new DOMRect(0, 0, 0, 0);
    }

    const layoutContainer = getEffectiveLayoutContainer(parent, sizingCtx) ?? parent;
    const prev = findVisualSibling(parent, referenceNode, "previous", sizingCtx);
    const next = findVisualSibling(parent, referenceNode, "next", sizingCtx);

    if (prev && next) {
        const arrangement = classifySiblingPair(prev.rect, next.rect);
        if (arrangement?.axis === "x") {
            const x = arrangement.prevBeforeNext
                ? (prev.rect.right + next.rect.left) / 2
                : (next.rect.right + prev.rect.left) / 2;
            const top = Math.min(prev.rect.top, next.rect.top);
            const height = Math.max(Math.max(prev.rect.bottom, next.rect.bottom) - top, MIN_VIRTUAL_LINE_LENGTH);
            return new DOMRect(x, top, 0, height);
        }
        if (arrangement?.axis === "y") {
            const y = arrangement.prevBeforeNext
                ? (prev.rect.bottom + next.rect.top) / 2
                : (next.rect.bottom + prev.rect.top) / 2;
            const left = Math.min(prev.rect.left, next.rect.left);
            const width = Math.max(Math.max(prev.rect.right, next.rect.right) - left, MIN_VIRTUAL_LINE_LENGTH);
            return new DOMRect(left, y, width, 0);
        }

        // Row wrap or non-overlapping diagonal pair: follow container flow axis.
        const flow = getContainerFlowAxis(layoutContainer, prev.node, sizingCtx);
        if (flow.axis === "horizontal") {
            const x = flow.reverse ? prev.rect.left : prev.rect.right;
            return new DOMRect(x, prev.rect.top, 0, Math.max(prev.rect.height, MIN_VIRTUAL_LINE_LENGTH));
        }
        const y = (prev.rect.bottom + next.rect.top) / 2;
        const left = Math.min(prev.rect.left, next.rect.left);
        const width = Math.max(Math.max(prev.rect.right, next.rect.right) - left, MIN_VIRTUAL_LINE_LENGTH);
        return new DOMRect(left, y, width, 0);
    }

    if (next) {
        const flow = getContainerFlowAxis(layoutContainer, next.node, sizingCtx);
        if (flow.axis === "horizontal") {
            const x = flow.reverse ? next.rect.right : next.rect.left;
            return new DOMRect(x, next.rect.top, 0, Math.max(next.rect.height, MIN_VIRTUAL_LINE_LENGTH));
        }
        const y = flow.reverse ? next.rect.bottom : next.rect.top;
        return new DOMRect(next.rect.left, y, Math.max(next.rect.width, MIN_VIRTUAL_LINE_LENGTH), 0);
    }

    if (prev) {
        const flow = getContainerFlowAxis(layoutContainer, prev.node, sizingCtx);
        if (flow.axis === "horizontal") {
            const x = flow.reverse ? prev.rect.left : prev.rect.right;
            return new DOMRect(x, prev.rect.top, 0, Math.max(prev.rect.height, MIN_VIRTUAL_LINE_LENGTH));
        }
        const y = flow.reverse ? prev.rect.top : prev.rect.bottom;
        return new DOMRect(prev.rect.left, y, Math.max(prev.rect.width, MIN_VIRTUAL_LINE_LENGTH), 0);
    }

    // Empty container or empty explicit dropzone.
    const contentBox = getContentBox(parent, sizingCtx);
    if (contentBox.width === 0 && contentBox.height === 0) {
        return new DOMRect(0, 0, 0, 0);
    }
    if (contentBox.height < 4) {
        return new DOMRect(contentBox.left, contentBox.top, Math.max(contentBox.width, MIN_VIRTUAL_LINE_LENGTH), 0);
    }
    return contentBox;
};

// Strictly less than SIBLING_ADJACENCY_TOLERANCE_PX (4px) so parting can never flip classifySiblingPair.
const PARTING_SHIFT_PX = 3;
const PARTING_MIN_INNER_GAP_PX = 4;

const computeVirtualDropZonePartingTargets = (
    parent: HTMLElement,
    referenceNode: ChildNode | null
): DropZonePartingTargets | null => {
    if (!parent.isConnected) {
        return null;
    }
    const sizingCtx = createSizingContext();
    const prev = findVisualSibling(parent, referenceNode, "previous", sizingCtx);
    const next = findVisualSibling(parent, referenceNode, "next", sizingCtx);
    if (!prev || !next || !(prev.node instanceof HTMLElement) || !(next.node instanceof HTMLElement)) {
        return null;
    }
    const arrangement = classifySiblingPair(prev.rect, next.rect);
    if (!arrangement || arrangement.gapPx < PARTING_MIN_INNER_GAP_PX) {
        return null;
    }

    // Only part into existing outer whitespace so siblings never collide in gap: 0 layouts.
    // Walk from DOM prev/next (not visually swapped first/second) so reversed/RTL layouts check outer neighbours.
    const outerBefore = findVisualSibling(parent, prev.node, "previous", sizingCtx);
    if (outerBefore) {
        const outerArr = classifySiblingPair(outerBefore.rect, prev.rect);
        if (outerArr && outerArr.axis === arrangement.axis && outerArr.gapPx < PARTING_SHIFT_PX) {
            return null;
        }
    }
    const outerAfter = findVisualSibling(parent, next.node.nextSibling, "next", sizingCtx);
    if (outerAfter) {
        const outerArr = classifySiblingPair(next.rect, outerAfter.rect);
        if (outerArr && outerArr.axis === arrangement.axis && outerArr.gapPx < PARTING_SHIFT_PX) {
            return null;
        }
    }

    const first = arrangement.prevBeforeNext ? prev : next;
    const second = arrangement.prevBeforeNext ? next : prev;

    return {
        axis: arrangement.axis,
        prev: first.node as HTMLElement,
        next: second.node as HTMLElement,
        shiftPx: PARTING_SHIFT_PX,
    };
};

const canAdvertiseImplicitContainerDropZone = (
    element: HTMLElement,
    context?: HtmlComponentDropZoneSizingContext
): boolean => {
    if (!element.isConnected) {
        return false;
    }
    if (!APPENDABLE_CONTAINER_TAGS.has(element.tagName.toLowerCase())) {
        return false;
    }
    // Exclude hidden and out-of-flow (position: absolute/fixed) elements so decorative
    // empty overlays/backdrops (e.g. hero glow/orbit <div>s) don't hijack drops.
    if (isOutOfFlowOrHidden(element, context)) {
        return false;
    }
    return element.getBoundingClientRect().width >= MIN_IMPLICIT_CONTAINER_WIDTH;
};

const computeBelowElementDropZoneRect = (
    element: HTMLElement,
    context?: HtmlComponentDropZoneSizingContext
): DOMRect => {
    if (!element.isConnected) {
        return new DOMRect(0, 0, 0, 0);
    }
    const style = getCachedComputedStyle(element, context);
    if (style.display === "none" || style.visibility === "hidden") {
        return new DOMRect(0, 0, 0, 0);
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0
        ? new DOMRect(rect.left, rect.bottom, Math.max(rect.width, MIN_VIRTUAL_LINE_LENGTH), 0)
        : new DOMRect(0, 0, 0, 0);
};

function designerEnableDropMode(self: HtmlComponent, dropping: DroppingSpecification, flags?: DropModeFlags) {
    const layoutProperties = toJs(dropping.pyLayoutProperties) as Record<string, string>;
    const providedDropzoneName = layoutProperties?.dropzone ?? undefined;

    const state = ensureState(self);
    const dropZones: DropZone[] = [];
    // The implicit default targets the whole root; explicit zones have comment boundaries.
    interface DropTarget {
        parent: HTMLElement;
        start: Comment | null;
        end: Comment | null;
        /** Non-container top-level root (e.g. blank form <center>): draw below element to match serializer append-after. */
        belowElement?: boolean;
    }

    // Adjacent zones share one insertion marker, including when either zone is empty.
    interface MarkerInfo {
        dropZone: DropZone;
        dropzoneName: string;
        host: DropTarget;
        minChildIdx: number;
        maxChildIdx: number | undefined;
        type: "head" | "tail" | "empty";
        order: number;
    }
    const headsByStart = new Map<Node, MarkerInfo>();
    const tailsByEnd = new Map<Node, MarkerInfo>();
    let neighbouringMarkerOrder = 0;

    const addNeighbouringMarker = (markerInfo: MarkerInfo) => {
        const { parent, start, end } = markerInfo.host;
        if (markerInfo.type !== "tail") headsByStart.set(start ?? parent, markerInfo);
        if (markerInfo.type !== "head") tailsByEnd.set(end ?? parent, markerInfo);
    };

    const removeNeighbouringMarker = (markerInfo: MarkerInfo) => {
        const { parent, start, end } = markerInfo.host;
        if (headsByStart.get(start ?? parent) === markerInfo) headsByStart.delete(start ?? parent);
        if (tailsByEnd.get(end ?? parent) === markerInfo) tailsByEnd.delete(end ?? parent);
    };

    const layoutPropsFromDropping =
        dropping?.pyLayoutProperties !== undefined ? toJs(dropping.pyLayoutProperties) : undefined;
    const components = self._Container.components ?? [];
    const sizingContext = createSizingContext();

    // Detached element used solely as the stable Map key in editState.dropZones;
    // never inserted into the live DOM so CSS Grid/Flex/Block layouts never reflow.
    const createMarker = () => document.createElement("div");

    const childEntriesByDropzone = new Map<string, { index: number; dom: Element | null; isHtmlComponent: boolean }[]>();
    components.forEach((component, index) => {
        const dropzoneName = normalizeDropzoneTarget(state.componentTargets.get(component));
        const childEntries = childEntriesByDropzone.get(dropzoneName) ?? [];
        childEntries.push({
            index,
            dom: component.anvil$hooks?.domElement ?? null,
            isHtmlComponent: component instanceof HtmlComponent,
        });
        childEntriesByDropzone.set(dropzoneName, childEntries);
    });

    // Ignore formatting whitespace between adjacent zone boundaries.
    const isWhitespaceNode = (node: Node | null) =>
        !!node && node.nodeType === Node.TEXT_NODE && node.textContent?.trim() === "";

    const nextMeaningfulSibling = (node: Node | null) => {
        let current = node?.nextSibling ?? null;
        while (current && isWhitespaceNode(current)) {
            current = current.nextSibling;
        }
        return current;
    };

    const previousMeaningfulSibling = (node: Node | null) => {
        let current = node?.previousSibling ?? null;
        while (current && isWhitespaceNode(current)) {
            current = current.previousSibling;
        }
        return current;
    };

    const findNeighbouringDropZone = (
        dropzoneName: string,
        hostElement: DropTarget,
        minChildIdx: number,
        maxChildIdx: number | undefined
    ): DropZone | null => {
        const isEmptyMarker = minChildIdx === 0 && maxChildIdx === undefined;
        const isHeadMarker = minChildIdx === 0 && maxChildIdx !== undefined;
        const isTailMarker = maxChildIdx === undefined && minChildIdx !== 0;

        const removeMarker = (markerInfo: MarkerInfo) => {
            const idx = dropZones.indexOf(markerInfo.dropZone);
            if (idx !== -1) {
                dropZones.splice(idx, 1);
            }
            removeNeighbouringMarker(markerInfo);
        };

        const neighbouringHostCandidates = [
            { host: previousMeaningfulSibling(hostElement.start ?? hostElement.parent), isNeighbouringAbove: true },
            { host: nextMeaningfulSibling(hostElement.end ?? hostElement.parent), isNeighbouringAbove: false },
        ];
        const neighbouringMarkerCandidates: { markerInfo: MarkerInfo; isNeighbouringAbove: boolean }[] = [];

        for (const { host, isNeighbouringAbove } of neighbouringHostCandidates) {
            const markerInfo = host && (isNeighbouringAbove ? tailsByEnd : headsByStart).get(host);
            if (markerInfo) {
                neighbouringMarkerCandidates.push({ markerInfo, isNeighbouringAbove });
            }
        }

        neighbouringMarkerCandidates.sort((a, b) => a.markerInfo.order - b.markerInfo.order);

        for (const { markerInfo: neighbouringMarker, isNeighbouringAbove } of neighbouringMarkerCandidates) {
            if (neighbouringMarker.dropzoneName === dropzoneName) {
                continue;
            }
            const isNeighbouringBelow = !isNeighbouringAbove;
            if (neighbouringMarker.type === "empty") {
                // always return the first empty marker
                if (isEmptyMarker) {
                    return neighbouringMarker.dropZone;
                }
                if (isHeadMarker && isNeighbouringAbove) {
                    return neighbouringMarker.dropZone;
                }
                if (isTailMarker && isNeighbouringBelow) {
                    return neighbouringMarker.dropZone;
                }
            } else if (isEmptyMarker) {
                if (isHeadMarker && isNeighbouringAbove) {
                    removeMarker(neighbouringMarker);
                    continue;
                }
                if (isTailMarker && isNeighbouringBelow) {
                    removeMarker(neighbouringMarker);
                    continue;
                }
                continue;
            } else if (isHeadMarker && isNeighbouringAbove && neighbouringMarker.type === "tail") {
                return neighbouringMarker.dropZone;
            } else if (isTailMarker && isNeighbouringBelow && neighbouringMarker.type === "head") {
                return neighbouringMarker.dropZone;
            }
        }

        return null;
    };

    const registerDropZone = (
        dropzoneName: string,
        hostElement: DropTarget,
        minChildIdx: number,
        maxChildIdx: number | undefined,
        layoutProps: Record<string, unknown>,
        referenceNode: ChildNode | null
    ) => {
        const isEmptyMarker = minChildIdx === 0 && maxChildIdx === undefined;
        const isHeadMarker = minChildIdx === 0 && maxChildIdx !== undefined;
        const isTailMarker = maxChildIdx === undefined && minChildIdx !== 0;
        const isNeighbouringMarker = isHeadMarker || isTailMarker || isEmptyMarker;

        // Check all existing markers for adjacency, not just those with the same position key
        // This allows us to coalesce markers from different dropzones that are adjacent in the DOM
        if (isNeighbouringMarker) {
            // we only care about head and tail dropzones
            const neighbouringDropZone = findNeighbouringDropZone(dropzoneName, hostElement, minChildIdx, maxChildIdx);
            if (neighbouringDropZone) {
                return neighbouringDropZone;
            }
        }

        const effectiveRef = referenceNode ?? hostElement.end;
        const computeBounds = (ctx?: HtmlComponentDropZoneSizingContext) =>
            hostElement.belowElement
                ? computeBelowElementDropZoneRect(hostElement.parent, ctx)
                : computeVirtualDropZoneRect(hostElement.parent, effectiveRef, ctx);
        const initialRect = computeBounds(sizingContext);
        if (initialRect.width === 0 && initialRect.height === 0) {
            return null;
        }

        // No existing marker claimed this insertion point (or we won the tie-break). Create one.
        const marker = createMarker();
        const dropZone: DropZone = {
            element: marker,
            anchorElement: hostElement.parent,
            expandable: false,
            getBounds: () => computeBounds(),
            getPartingTargets: hostElement.belowElement
                ? undefined
                : () => computeVirtualDropZonePartingTargets(hostElement.parent, effectiveRef),
            dropInfo: {
                minChildIdx,
                maxChildIdx,
                layout_properties: { ...layoutProps },
            },
        };
        dropZones.push(dropZone);
        // Store marker info for future coalescing checks
        if (isNeighbouringMarker) {
            addNeighbouringMarker({
                dropZone,
                dropzoneName,
                host: hostElement,
                minChildIdx,
                maxChildIdx,
                type: isEmptyMarker ? "empty" : isHeadMarker ? "head" : "tail",
                order: neighbouringMarkerOrder++,
            });
        }
        return dropZone;
    };

    const isActiveYamlCarrier = !!(self as HtmlComponent & { anvil$yamlCarrier?: { active?: boolean } })
        .anvil$yamlCarrier?.active;
    const hideGeneratedDropzones = !!flags?.asCustomComponentContainer && !isActiveYamlCarrier;
    // Passive CCCs are supplied in runtime shape via openRuntimeFormItem(), so any
    // user-authored dropzone that has been consumed by the template has already
    // been reparsed away. The remaining $ namespace is parser/designer bookkeeping
    // and should not be exposed as a CCC drop target.
    const advertisedDropzones: [string, DropTarget][] = [];
    let hasExplicitDropzone = false;
    for (const [name, dropzone] of state.dropzones) {
        const isGenerated = name.startsWith(INTERNAL_DROPZONE_NAME_PREFIX);
        if (!isGenerated) {
            hasExplicitDropzone = true;
        }
        if (hideGeneratedDropzones && isGenerated) {
            continue;
        }
        const parent = dropzone.end.parentElement;
        if (!parent) {
            continue;
        }
        if (isGenerated && NON_DROPPABLE_HTML_TAGS.has(parent.tagName.toLowerCase())) {
            const entries = childEntriesByDropzone.get(normalizeDropzoneTarget(name)) ?? [];
            const hasNonHtmlAnvilChild = entries.some((entry) => !entry.isHtmlComponent);
            if (!hasNonHtmlAnvilChild) {
                continue;
            }
        }
        advertisedDropzones.push([name, { parent, ...dropzone }]);
    }

    // Advertise an implicit default dropzone when no explicit dropzone exists and nothing
    // was advertised (including when every parser-generated dropzone was filtered out):
    // always on the active YAML carrier root, and on empty/leaf block containers promoted in the designer.
    if (
        advertisedDropzones.length === 0 &&
        !hasExplicitDropzone &&
        (isActiveYamlCarrier ||
            (!flags?.asCustomComponentContainer &&
                canAdvertiseImplicitContainerDropZone(state.activeElement, sizingContext)))
    ) {
        // renderHtml() sets activeElement to the single root element when present,
        // and leaves activeElement === rootElement for empty or multi-root fragments.
        const hasSingleRootElement = state.activeElement !== state.rootElement;
        const hasExistingDefaultChildren = (childEntriesByDropzone.get(DEFAULT_DROPZONE_NAME)?.length ?? 0) > 0;
        const belowElement =
            isActiveYamlCarrier &&
            hasSingleRootElement &&
            !hasExistingDefaultChildren &&
            !APPENDABLE_CONTAINER_TAGS.has(state.activeElement.tagName.toLowerCase());
        advertisedDropzones.push([
            DEFAULT_DROPZONE_NAME,
            { parent: state.activeElement, start: null, end: null, belowElement },
        ]);
    }

    for (const [dropzoneName, hostElement] of advertisedDropzones) {
        if (!hostElement.parent.isConnected) {
            continue;
        }
        if (providedDropzoneName && providedDropzoneName !== dropzoneName) {
            continue;
        }

        const baseLayoutProperties: Record<string, unknown> = {
            ...(layoutPropsFromDropping ?? {}),
        };

        // HtmlComponent treats the default dropzone as implicit: children dropped there do
        // not store layout_properties.dropzone. Named dropzones must opt in explicitly.
        if (dropzoneName !== DEFAULT_DROPZONE_NAME) {
            baseLayoutProperties.dropzone = dropzoneName;
        }

        const childEntries = childEntriesByDropzone.get(normalizeDropzoneTarget(dropzoneName)) ?? [];

        // No children in this dropzone: allow insertion anywhere in the container's
        // component list. This matches DesignHtmlTemplate's behaviour of advertising
        // a single range [0, end] for an empty dropzone.
        if (!childEntries.length) {
            registerDropZone(dropzoneName, hostElement, 0, undefined, baseLayoutProperties, null);
            continue;
        }

        // There are existing components in this dropzone. We construct ranges that
        // behave like DesignHtmlTemplate:
        //   - Start with minChildIdx = 0
        //   - For each child at index i, advertise a gap [minChildIdx, i]
        //   - Then advance minChildIdx to i + 1
        //   - Finally, add a "tail" gap from the last minChildIdx to the end
        let minChildIdx = 0;

        childEntries.forEach((entry) => {
            const referenceNode =
                entry.dom && entry.dom.nodeType === Node.ELEMENT_NODE && entry.dom.parentElement === hostElement.parent
                    ? entry.dom
                    : null;
            registerDropZone(dropzoneName, hostElement, minChildIdx, entry.index, baseLayoutProperties, referenceNode);
            minChildIdx = entry.index + 1;
        });
        const lastEntry = childEntries[childEntries.length - 1];
        const referenceForTail =
            lastEntry.dom &&
            lastEntry.dom.nodeType === Node.ELEMENT_NODE &&
            lastEntry.dom.parentElement === hostElement.parent
                ? lastEntry.dom.nextSibling
                : null;
        // Tail gap: allow any insertion index >= minChildIdx. We model this as
        // [minChildIdx, undefined], mirroring the behaviour of DesignHtmlTemplate's
        // final drop zone.
        registerDropZone(dropzoneName, hostElement, minChildIdx, undefined, baseLayoutProperties, referenceForTail);
    }
    return dropZones;
}

/*!defClass(anvil,HtmlComponent,Container)!*/
