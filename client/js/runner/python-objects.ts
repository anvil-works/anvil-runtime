// TODO: The Python types in this file belong in the global Anvil module. This should probably be unified at some
// point, but anvil.js is already 1300 lines of JS, so we're doing it here for now.
import {
    Args,
    Kws,
    Suspension,
    chainOrSuspend,
    checkCallable,
    isTrue,
    objectRepr,
    pyAttributeError,
    pyCallOrSuspend,
    pyCallable,
    pyDict,
    pyException,
    pyIsSubclass,
    pyList,
    pyNone,
    pyObject,
    pySetAttr,
    pyStr,
    pySuper,
    pyType,
    toJs,
    toPy,
    tryCatchOrSuspend,
} from "../@Sk";
import {
    Component,
    ComponentConstructor,
    ContainerDesignInfo,
    DropZone,
    DroppingSpecification,
    ToolboxItem,
    addEventHandler,
    raiseEventOrSuspend,
} from "../components/Component";
import {
    ParsedFormSpec,
    getAnvilComponentInstantiator,
    getNamedFormInstantiator,
    maybeParseCustomComponentSpecForInstantiation,
} from "./instantiation";
import {
    anvilMod,
    getModule,
    importFrom,
    initNativeSubclass,
    iterKws,
    kwsToObj,
    objToKws,
    reportError,
    s_add_component,
    s_clear,
    s_hide,
    s_init_subclass,
    s_layout,
    s_refresh_data_bindings,
    s_remove_from_parent,
    s_show,
    s_slots,
    s_x_anvil_associated_with_form,
    s_x_anvil_associated_with_layout,
    s_x_anvil_classic_hide,
    s_x_anvil_classic_show,
    strError,
} from "./py-util";

interface SlotConstructor extends pyType<Slot> {
    new (
        getPyContainer?: () => Suspension | pyObject,
        index?: number,
        setLayoutProps?: { [prop: string]: any },
        oneComponent?: boolean,
        templateSpec?: ToolboxItem
    ): Slot;
}

export interface DropModeFlags {
    asComponent?: boolean;
    /** Allow a drop zone to move existing components or slots by updating their layout properties. */
    allowOtherUpdates?: boolean;
    asCustomComponentContainer?: boolean;
}

export interface HasRelevantHooks {
    enableDropMode: (dropping: DroppingSpecification, flags?: DropModeFlags) => DropZone[];
    disableDropMode: () => void;
    getContainerDesignInfo(component: Component): ContainerDesignInfo;
}

interface SlotCache {
    pyTarget: pyObject;
    hooks: HasRelevantHooks;
    pyAddComponent: pyCallable;
}

interface SlotState extends HasRelevantHooks {
    getPyTarget: () => pyObject | Suspension;
    insertionIndex: number;
    cache?: SlotCache;
    fillCache: () => SlotCache | Suspension;
    pyLayoutProps: pyDict;
    components: Component[];
    oneComponent: boolean;
    lastUse: null | pyObject;
    canAddComponent: () => boolean;
    templateSpec?: ToolboxItem;
    placeholderText?: string;
    // TODO I tried to be clever with Typescript type merging and it didn't work, so sticking this into the runtime
    templateComponent?: Component;
    placeholderComponent?: Component;
    ensurePlaceholder?: () => void | Suspension;
    removePlaceholder: () => pyObject | Suspension;
    earlierSlots: Slot[];
    calculateOffset(): number;
}

export interface Slot extends pyObject {
    _slotState: SlotState;
}

function mkSlotState(
    getPyTarget: () => Suspension | pyObject,
    insertionIndex: number,
    pyLayoutProps: pyDict,
    oneComponent: boolean,
    templateSpec: ToolboxItem | undefined
): SlotState {
    return {
        getPyTarget: getPyTarget,
        pyLayoutProps,
        insertionIndex,
        components: [],
        oneComponent,
        templateSpec,
        lastUse: null,
        earlierSlots: [],
        canAddComponent() {
            return this.components.length === 0 || !this.oneComponent;
        },
        removePlaceholder() {
            const placeholder = this.placeholderComponent;
            if (!placeholder) {
                return pyNone;
            }
            this.placeholderComponent = undefined;
            const pyRemoveFromParent = Sk.abstr.gattr(placeholder, s_remove_from_parent) as pyCallable;
            return Sk.misceval.callsimOrSuspendArray(pyRemoveFromParent);
        },
        fillCache() {
            return (
                this.cache ||
                chainOrSuspend(getPyTarget(), (pyTarget) =>
                    chainOrSuspend(pyTarget._slotState?.fillCache(), () => {
                        const pyAddComponent = Sk.abstr.gattr(pyTarget, s_add_component) as pyCallable;
                        return (this.cache = {
                            pyTarget,
                            pyAddComponent,
                            hooks: pyTarget.anvil$hooks || pyTarget._slotState,
                        });
                    })
                )
            );
        },
        calculateOffset() {
            let offset = 0;
            for (const s of this.earlierSlots) {
                offset += s._slotState.components.length;
                if (s._slotState.placeholderComponent) {
                    offset += 1;
                }
            }
            return offset;
        },
        enableDropMode(dropping, flags) {
            const pyLayoutProperties = (dropping.pyLayoutProperties || new pyDict()).nb$or(this.pyLayoutProps);
            const offset = this.calculateOffset();
            const dropZones: DropZone[] =
                this.cache?.hooks.enableDropMode?.(
                    {
                        ...dropping,
                        pyLayoutProperties,
                        minChildIdx: this.insertionIndex + offset,
                        maxChildIdx: this.insertionIndex + offset + this.components.length,
                    },
                    flags
                ) || [];
            const filteredDropzones = dropZones
                .filter(
                    ({ element, dropInfo: { minChildIdx, maxChildIdx, layout_properties } = {} }) =>
                        ((minChildIdx === undefined && maxChildIdx === undefined) || // This DZ will accept a component at any index
                            (maxChildIdx === undefined &&
                                minChildIdx !== undefined &&
                                minChildIdx <= this.insertionIndex + offset + this.components.length) ||
                            (minChildIdx === undefined &&
                                maxChildIdx !== undefined &&
                                maxChildIdx >= this.insertionIndex + offset) ||
                            (minChildIdx !== undefined &&
                                maxChildIdx !== undefined &&
                                minChildIdx <= this.insertionIndex + offset + this.components.length &&
                                maxChildIdx >= this.insertionIndex + offset)) &&
                        this.pyLayoutProps
                            .$items()
                            .every(([pyPropName, pyPropVal]) =>
                                Sk.misceval.richCompareBool(
                                    toPy(layout_properties?.[pyPropName.toString()]),
                                    pyPropVal,
                                    "Eq"
                                )
                            )
                )
                .map(({ dropInfo: { minChildIdx, maxChildIdx, layout_properties, ...dropInfo } = {}, ...dz }) => ({
                    ...dz,
                    dropInfo: {
                        ...dropInfo,
                        layout_properties: Object.fromEntries(
                            Object.entries(layout_properties ?? {}).filter(
                                ([k, v]) => !this.pyLayoutProps.quick$lookup(new pyStr(k))
                            )
                        ),
                        minChildIdx:
                            minChildIdx === undefined
                                ? undefined
                                : Math.max(minChildIdx - this.insertionIndex - offset, 0),
                        maxChildIdx:
                            maxChildIdx === undefined
                                ? undefined
                                : Math.min(maxChildIdx - this.insertionIndex - offset, this.components.length),
                        _originalMinChildIdx: minChildIdx, // For debugging
                        _originalMaxChildIdx: maxChildIdx,
                    },
                }));

            console.log(
                toJs(this.pyLayoutProps),
                "got DZs from parent",
                dropZones,
                "with offset",
                offset,
                "target",
                this.cache?.pyTarget,
                "insertion idx",
                this.insertionIndex,
                "components",
                this.components.length,
                "Filtered DZs:",
                filteredDropzones
            );
            return filteredDropzones;
        },
        disableDropMode() {
            this.cache?.hooks.disableDropMode();
        },
        getContainerDesignInfo(pyComponent) {
            const di = this.cache?.hooks.getContainerDesignInfo?.(pyComponent);
            return {
                ...(di || {}),
                layoutPropertyDescriptions: (di?.layoutPropertyDescriptions || []).filter(
                    (lpd) => !pyLayoutProps.quick$lookup(new pyStr(lpd.name))
                ),
            };
        },
    };
}

export const Slot: SlotConstructor = Sk.abstr.buildNativeClass("anvil.Slot", {
    constructor: function Slot(getPyContainer, insertionIndex, layoutProps, oneComponent, templateSpec) {
        if (getPyContainer) {
            this._slotState = mkSlotState(
                getPyContainer,
                insertionIndex!,
                toPy(layoutProps || {}),
                !!oneComponent,
                templateSpec
            );
        }
    },
    slots: {
        tp$init(args, kwargs) {
            Sk.abstr.checkArgsLen("Slot", args, 2, 3);
            const [pyContainer, pyInsertionIndex, pyLayoutProps, pyTemplateSpec] = args as [
                pyObject,
                pyObject,
                pyObject,
                pyObject | undefined,
            ];
            const insertionIndex = toJs(pyInsertionIndex);
            if (typeof insertionIndex !== "number") {
                throw new Sk.builtin.TypeError("the second argument (insertion index) should be an integer");
            }
            if (!(pyLayoutProps instanceof Sk.builtin.dict)) {
                throw new Sk.builtin.TypeError("the third argument (layout properties) should be a dict");
            }
            if (pyTemplateSpec && !(pyTemplateSpec instanceof Sk.builtin.dict) && pyTemplateSpec !== pyNone) {
                throw new Sk.builtin.TypeError("the third argument (template spec) should be a dict or None");
            }
            const { one_component } = kwsToObj(kwargs);
            this._slotState = mkSlotState(
                () => pyContainer,
                insertionIndex,
                pyLayoutProps,
                isTrue(one_component),
                toJs(pyTemplateSpec) as ToolboxItem
            );
        },
    },
    methods: {
        add_component: {
            $meth(args, kwargs) {
                Sk.abstr.checkArgsLen("add_component", args, 1, 1);
                const [pyComponent] = args;
                const layoutProps = kwsToObj(kwargs);

                const { _slotState } = this;

                // Overwrite layout props with props this slot sets
                for (const [k, v] of _slotState.pyLayoutProps.$items()) {
                    layoutProps[k.toString()] = v;
                }

                // Adjust for index
                const givenIndex = toJs(layoutProps["index"]);
                const insertionIndex = givenIndex != null ? givenIndex : _slotState.components.length;
                if (typeof insertionIndex !== "number") {
                    throw new Sk.builtin.ValueError("index= must be a number");
                }
                const offset = _slotState.calculateOffset();
                layoutProps["index"] = new Sk.builtin.int_(insertionIndex + _slotState.insertionIndex + offset);

                //console.log("Inserting", pyComponent, "into slot at index", layoutProps["index"].v, "because this slot has insertion index", _slotState.insertionIndex, "and offset", offset);

                const nextKws = objToKws(layoutProps);
                if (!_slotState.canAddComponent()) {
                    throw new Sk.builtin.ValueError("There is already a component in this slot");
                }
                _slotState.lastUse = pyComponent;

                return chainOrSuspend(
                    _slotState.removePlaceholder(),
                    () => _slotState.fillCache(),
                    ({ pyAddComponent }) => Sk.misceval.callsimOrSuspendArray(pyAddComponent, [pyComponent], nextKws),
                    () => {
                        // Add it to components
                        pyComponent.anvilComponent$onRemove(() => {
                            _slotState.components = _slotState.components.filter((c) => c !== pyComponent);
                            if (_slotState.components.length === 0) {
                                return _slotState.ensurePlaceholder?.();
                            }
                        });
                        _slotState.components.push(pyComponent);
                        return pyNone;
                    }
                );
            },
            $flags: { FastCall: true },
        },
        get_components: {
            $meth() {
                return new pyList([...this._slotState.components]);
            },
            $flags: { NoArgs: true },
        },
        clear: {
            $meth() {
                for (const c of [...this._slotState.components]) {
                    Sk.misceval.callsim(Sk.abstr.gattr(c, s_remove_from_parent));
                }
                this._slotState.components = []; // just in case
                return pyNone;
            },
            $flags: { NoArgs: true },
        },
        offset_by_slot: {
            $meth(args) {
                Sk.abstr.checkArgsLen("offset_by_slot", args, 1, 1);
                const [pySlot] = args;
                this._slotState.earlierSlots.push(pySlot);
                return pyNone;
            },
            $flags: { FastCall: true },
        },
    },
});
/*!defMethod(_,target_container,insertion_index,[layout_properties])!2*/ ({
    $doc: "A Slot class represents a way to add components to an underlying container. You will rarely instantiate a Slot on its own; instead your form's layout will contain Slots to which you can add components.",
    anvil$args: {
        target_container: "The target container into which components added to this slot will be added.",
        insertion_index:
            "The starting index (within the target container) at which components added to this slot will be inserted.",
        layout_properties:
            "A dictionary of layout properties that will be passed as keyword arguments to the target container's add_component() call, overriding any values provided to the slot's add_component().",
    },
});
["__init__"];
/*!defMethod(_,component,[index=None],**layout_properties)!2*/ ({
    $doc: "Add a component to this slot.\n\nCalling add_component() on a Slot will add the specified component to its target container.",
    anvil$args: {
        component: "The component to add to this slot.",
        index: "The index, within the slot, at which the component is to be inserted. Note: This argument is index is within the Slot, not within the target container. The Slot will adjust for its own insertion_index, as well as components in any previous slots registered with offset_by_slot(), when computing the index= parameter to the target container's add_component() method.",
        layout_properties:
            "Layout properties will be passed on as keyword arguments to the target container's add_component() method, unless overridden by the Slot.",
    },
});
["add_component"];
/*!defMethod(_,offset_by_slot)!2*/ ({
    $doc: "Inform this Slot of an earlier Slot with the same target container. Future calls to add_component() will take account of any components inserted into the earlier slot when calculating the insertion index for the target container, thereby preserving ordering between the two slots' components.",
    anvil$args: {
        earlier_slot:
            "The Slot whose contents will offset this Slot's target indices. This argument must be a Slot object with the same target container as this one, and the same or earlier insertion_index.",
    },
});
["offset_by_slot"];
/*!defClass(anvil,Slot)!*/

export function getComponentClass(typeSpec: string, defaultDepAppId: string): ComponentConstructor | Suspension {
    const parsedFormSpec = maybeParseCustomComponentSpecForInstantiation(typeSpec, defaultDepAppId);
    if (!parsedFormSpec) {
        return anvilMod[typeSpec] as ComponentConstructor;
    }
    const formModuleName = parsedFormSpec.packageQualifiedFormName;

    return chainOrSuspend(
        tryCatchOrSuspend(
            () => getModule(formModuleName, true),
            (exception) => {
                // This is probably user code, so surface it:
                // @ts-ignore
                reportError(exception);
                throw `Error importing ${formModuleName}: ${strError(exception)}`;
            }
        ),
        () => importFrom<ComponentConstructor>(formModuleName, parsedFormSpec.leafName)
    );
}

type InstantiateFn = (kwargs?: Kws, pathId?: string | number) => Component | Suspension;

interface LayoutSubclassHooks {
    layout:
        | { type: "form"; parsedFormSpec: ParsedFormSpec }
        | { type: "builtin"; name: string }
        | { type: "constructor"; constructor: pyCallable };
}
interface WithLayoutConstructor extends ComponentConstructor {
    _withLayoutSubclass?: LayoutSubclassHooks;
    new (): WithLayout;
}

export interface WithLayout extends Component {
    $d: pyDict;
    _withLayout: {
        kwargs?: Kws;
        // TODO what is the type of pyLayout?
        onAssociate?(pyLayout: Component, pyForm: WithLayout): pyObject | Suspension;
        onDissociate?(pyLayout: Component, pyForm: WithLayout): pyObject | Suspension;
        domElement: HTMLElement | undefined | null;
        pyLayout?: Component | null;
        _pyLayout?: Component | null;
        _withLayoutSubclass?: LayoutSubclassHooks;
        reuseCandidates?: LayoutReuseCandidates;
    };
    $getLayout(this: WithLayout): Component | pyObject | Suspension;
    $associateLayout(this: WithLayout, layout: Component): pyObject | Suspension;
    $setupPageState(this: WithLayout): void;
    $requireLayout(this: WithLayout, fn: (layout: Component) => any): any;
}

type LayoutSpec = LayoutSubclassHooks["layout"];
type WithDeclaredLayout = WithLayout & {
    _withLayout: WithLayout["_withLayout"] & { _withLayoutSubclass: LayoutSubclassHooks };
};
type LayoutComponent = Component & { anvil$customPropsDefaults: Record<string, unknown> };
type PySlots = pyDict<pyStr, Slot>;

function hasDeclaredLayout(form: Component | null | undefined): form is WithDeclaredLayout {
    return form != null && "_withLayout" in form && form._withLayout._withLayoutSubclass !== undefined;
}

function layoutsAreCompatible(a: LayoutSpec, b: LayoutSpec): boolean {
    if (a.type !== b.type) {
        return false;
    }
    switch (a.type) {
        case "form":
            return (
                b.type === "form" &&
                a.parsedFormSpec.packageQualifiedFormName === b.parsedFormSpec.packageQualifiedFormName
            );
        case "builtin":
            return b.type === "builtin" && a.name === b.name;
        case "constructor":
            return b.type === "constructor" && a.constructor === b.constructor;
    }
}

// Navigation can give the outgoing page's layouts to the incoming page instead of constructing
// new ones. We reuse as much as we can: if PageA -> SectionA -> Shell is replaced by
// PageB -> SectionB -> Shell, we have to construct a new SectionB, but we can reuse the Shell.
//
// How we do this: open_form() calls createLayoutReuse(), which builds a list of the outgoing
// WithLayouts whose layouts might be reused. We then give these candidates to the incoming form
// (if it's an instance of a WithLayout subclass). WithLayout.$getLayout() lazily consults this
// list and reuses the first compatible layout it finds. Only if it can't does it construct a
// brand new layout, and then it offers the same candidates to that new layout.
//
// So PageB finds no matching candidate, creates its own SectionB, and gives it the candidates.
// SectionB, however, finds that there is already a layout of type Shell to reuse, and does so.
//
// A form that already has a layout when the candidates arrive (because application code
// assigned one, or a hide handler read it) keeps that layout.
interface LayoutReuseCandidates {
    // Outgoing forms that own a layout, from the page outward: [PageA, SectionA] above.
    // Moving a layout needs its old owner's kwargs and onDissociate callback. Emptied once a
    // layout is taken or navigation finishes, so a stale offer constructs a new layout instead.
    owners: WithDeclaredLayout[];
    layoutTaken: boolean;
}

function offerReuseCandidates(form: Component, candidates: LayoutReuseCandidates): boolean {
    if (!candidates.owners.length || !hasDeclaredLayout(form) || form._withLayout.pyLayout) {
        return false;
    }
    form._withLayout.reuseCandidates = candidates;
    return true;
}

// Find a form (from the list of candidates) whose layout this incoming form can reuse.
function findReusableLayoutOwner(form: WithDeclaredLayout, { owners }: LayoutReuseCandidates) {
    // Owners run from the page outward, so the innermost compatible layout wins.
    return owners.find((owner) =>
        layoutsAreCompatible(form._withLayout._withLayoutSubclass.layout, owner._withLayout._withLayoutSubclass.layout)
    );
}

export function createLayoutReuse(incoming: Component, outgoing: Component | null) {
    if (!hasDeclaredLayout(incoming) || incoming._withLayout.pyLayout) return null;
    const owners: WithDeclaredLayout[] = [];
    for (
        let owner = outgoing;
        hasDeclaredLayout(owner) && owner._withLayout.pyLayout;
        owner = owner._withLayout.pyLayout
    ) {
        owners.push(owner);
    }
    if (!owners.length) return null;
    const candidates: LayoutReuseCandidates = { owners, layoutTaken: false };
    return {
        // Returns false if anything has already set up a layout for the incoming form.
        offerToIncoming() {
            return offerReuseCandidates(incoming, candidates);
        },
        // Whether an incoming form reused an outgoing layout during this navigation.
        get layoutTaken() {
            return candidates.layoutTaken;
        },
        // Expire any remaining offers so later .layout reads construct fresh layouts.
        dispose() {
            candidates.owners.length = 0;
        },
    };
}

function reuseLayout(newForm: WithLayout, oldForm: WithDeclaredLayout) {
    const newWithLayout = newForm._withLayout;
    const oldWithLayout = oldForm._withLayout;
    // Remove the layout from the old form, clear its slots, reset its properties, and give it to the new form.
    const pyLayout = oldWithLayout.pyLayout! as LayoutComponent;
    oldWithLayout.pyLayout = undefined;
    const slots = pyLayout.tp$getattr<PySlots>(s_slots);

    return chainOrSuspend(
        null,
        // Clear the layout's slots
        ...slots.$items().map(([, slot]) => () => {
            const clear = slot.tp$getattr<pyCallable>(s_clear);
            return pyCallOrSuspend(clear, []);
        }),

        // Set properties of the layout from the new form's kwargs, clearing any that were set by the old form.
        ...(function* () {
            const { kwargs } = newWithLayout;
            const oldFormKwargs = kwsToObj(oldWithLayout.kwargs);
            for (const [k, v] of iterKws(kwargs)) {
                yield () => pySetAttr(pyLayout, new pyStr(k), v, true);
                delete oldFormKwargs[k];
            }
            // Any remaining oldFormKwargs indicate properties that should be reset to their default value
            for (const k of Object.keys(oldFormKwargs)) {
                yield () => pySetAttr(pyLayout, new pyStr(k), toPy(pyLayout.anvil$customPropsDefaults[k]), true);
            }
        })(),

        // now that the properties have been set, refresh data bindings
        () => pyLayout.tp$getattr(s_refresh_data_bindings, true),
        (rdbMethod) => rdbMethod && pyCallOrSuspend(rdbMethod),

        // Dissociate from the old form
        () => oldWithLayout.onDissociate?.(pyLayout, oldForm) ?? pyNone,

        // Associate with the new form
        () => newForm.$associateLayout(pyLayout),
        () => newForm._withLayout.pyLayout!
    );
}

function constructLayout(form: WithDeclaredLayout, candidates?: LayoutReuseCandidates) {
    const { kwargs, _withLayoutSubclass } = form._withLayout;
    const layoutSpec = _withLayoutSubclass.layout;

    return tryCatchOrSuspend(
        () =>
            chainOrSuspend(
                layoutSpec.type === "form"
                    ? getNamedFormInstantiator(layoutSpec.parsedFormSpec, form)
                    : layoutSpec.type === "builtin"
                      ? getAnvilComponentInstantiator({ fromYaml: false, requestingComponent: form }, layoutSpec.name)
                      : (kws?: Kws) => pyCallOrSuspend(layoutSpec.constructor, [], kws),
                (instantiate) => instantiate(kwargs) as Component,
                (layout) => {
                    // Our newly constructed layout might itself have a layout. If we have reusable layouts,
                    // offer them to it now: the association callback might read its .layout, and we want
                    // that read to reuse an outgoing layout if possible.
                    if (candidates) offerReuseCandidates(layout, candidates);
                    return form.$associateLayout(layout);
                },
                () => form._withLayout.pyLayout!
            ),
        (e) => {
            // See #5358 - Attribute Errors thrown when instantiating a layout are not likely to propagate
            // to the user, so we wrap it in an Exception and re-throw.
            if (e instanceof pyAttributeError) {
                const wrapE = new pyException(
                    `Failed to instantiate layout for ${objectRepr(form)}: got ${objectRepr(e)}`
                );
                wrapE.traceback = e.traceback;
                e = wrapE;
            }
            throw e;
        }
    );
}

export const WithLayout: WithLayoutConstructor = Sk.abstr.buildNativeClass("anvil.WithLayout", {
    constructor: function WithLayout() {
        this.$d = new pyDict();
    },

    base: Component,

    slots: {
        tp$new(args, kwargs) {
            const { _withLayoutSubclass } = this.constructor as WithLayoutConstructor;
            const self = Component.prototype.tp$new.call(this, []) as WithLayout;
            const [pyOnAssociate, pyOnDissociate] = args;
            const onAssociate = checkCallable(pyOnAssociate)
                ? (pyLayout: Component, pyForm: WithLayout) => pyOnAssociate.tp$call([pyLayout, pyForm])
                : undefined;
            const onDissociate = checkCallable(pyOnDissociate)
                ? (pyLayout: Component, pyForm: WithLayout) => pyOnDissociate.tp$call([pyLayout, pyForm])
                : undefined;

            self._withLayout = {
                kwargs,
                onAssociate,
                onDissociate,
                domElement: null,
                _pyLayout: null,
                _withLayoutSubclass,
                get pyLayout() {
                    return this._pyLayout;
                },
                set pyLayout(v) {
                    if (this._pyLayout) {
                        delete this._pyLayout._Component.portalParent;
                        this.domElement = null;
                    }
                    this._pyLayout = v;
                    self.$setupPageState();
                },
            };

            addEventHandler(self, s_x_anvil_classic_show, () => raiseEventOrSuspend(self, s_show));
            addEventHandler(self, s_x_anvil_classic_hide, () => raiseEventOrSuspend(self, s_hide));

            return self;
        },
        tp$init(args, kwargs) {
            const [pyOnAssociate, pyOnDissociate] = args;
            if (pyOnAssociate) {
                this._withLayout.onAssociate = (pyLayout, pyForm) => pyCallOrSuspend(pyOnAssociate, [pyLayout, pyForm]);
            }
            if (pyOnDissociate) {
                this._withLayout.onDissociate = (pyLayout, pyForm) =>
                    pyCallOrSuspend(pyOnDissociate, [pyLayout, pyForm]);
            }
            if (kwargs && kwargs.length !== 0) {
                this._withLayout.kwargs = kwargs;
            }
        },
    },
    proto: {
        $associateLayout(layout) {
            this._withLayout.pyLayout = layout;
            // Notify the direct pair only, after its components and bindings are set up.
            // An unchanged outer pair is not notified again when an inner page changes.
            return chainOrSuspend(
                this._withLayout.onAssociate?.(layout, this),
                () => raiseEventOrSuspend(this, s_x_anvil_associated_with_layout, ["layout", layout]),
                () => raiseEventOrSuspend(layout, s_x_anvil_associated_with_form, ["form", this]),
                () => pyNone
            );
        },
        $getLayout() {
            // Consume the offer before any callback can run, so a reentrant read can't start a second transfer.
            const candidates = this._withLayout.reuseCandidates;
            delete this._withLayout.reuseCandidates;
            const { pyLayout } = this._withLayout;
            if (pyLayout) {
                return pyLayout;
            }
            if (!hasDeclaredLayout(this)) {
                return pyNone;
            }
            if (candidates) {
                const oldOwner = findReusableLayoutOwner(this, candidates);
                if (oldOwner) {
                    // Outgoing forms up to oldOwner cache the outermost layout's DOM node, which is moving.
                    // Clear them so reopening the old page rebuilds its DOM.
                    for (const owner of candidates.owners) {
                        owner._withLayout.domElement = null;
                        if (owner === oldOwner) break;
                    }
                    // The reused layout keeps its outer layouts, so nothing is left for other forms to reuse.
                    candidates.owners.length = 0;
                    candidates.layoutTaken = true;
                    return reuseLayout(this, oldOwner);
                }
            }
            return constructLayout(this, candidates);
        },
        $requireLayout(fn) {
            return chainOrSuspend(Sk.abstr.gattr<Component>(this, s_layout, true), (pyLayout) => {
                return chainOrSuspend(pyLayout.anvil$hooks.setupDom(), () => fn(pyLayout));
            });
        },
        $setupPageState() {
            const withLayoutPageState = this._Component.pageState;
            const pyLayout = this._withLayout.pyLayout;
            if (!pyLayout) return;

            const layoutPageState = pyLayout._Component.pageState;
            layoutPageState.ancestorsVisible =
                withLayoutPageState.ancestorsVisible && withLayoutPageState.currentlyVisible;
            layoutPageState.ancestorsMounted =
                withLayoutPageState.ancestorsMounted && withLayoutPageState.currentlyMounted;
            layoutPageState.currentlyMounted = true;
            Object.defineProperty(pyLayout._Component, "portalParent", {
                get: () => {
                    return this._Component.parent;
                },
                configurable: true,
            });
            this._Component.parent?.setVisibility?.(layoutPageState.currentlyVisible);
        },
        anvil$hookSpec: {
            setupDom(this: WithLayout) {
                return (
                    this._withLayout.domElement ||
                    this.$requireLayout((layout) => {
                        // TODO could layout.anvil$hooks.domElement be undefined here?
                        return (this._withLayout.domElement = layout.anvil$hooks.domElement as HTMLElement);
                    })
                );
            },
            getDomElement() {
                return (this as unknown as WithLayout)._withLayout.domElement;
            },
            getEvents() {
                return [
                    {
                        name: "show",
                        description: "When the form is shown on the page",
                        parameters: [],
                        important: true,
                    },
                    {
                        name: "hide",
                        description: "When the form is hidden on the page",
                        parameters: [],
                        important: true,
                    },
                ];
            },
        },
    },
    flags: {
        sk$klass: true,
    },
    classmethods: {
        __init_subclass__: {
            $meth(args: Args, kws?: Kws) {
                const kwMap = kwsToObj(kws);
                type LayoutFromYaml = { type: string; defaultDepAppId: string };
                type Layout = ComponentConstructor | LayoutFromYaml | undefined;

                const fromYaml = (layoutClass: Layout): layoutClass is LayoutFromYaml => {
                    return !!layoutClass && typeof (layoutClass as LayoutFromYaml).type === "string";
                };

                const layoutClass = kwMap["layout"] as Layout;

                if (fromYaml(layoutClass)) {
                    // This is a YAML spec passed from form.ts
                    // Delay the actual type lookup until the first one gets instantiated; otherwise you might try to look up
                    // a form template that hasn't been created yet. Not an issue for layouts created directly in Python.
                    const { type, defaultDepAppId } = layoutClass;
                    const parsedFormSpec = maybeParseCustomComponentSpecForInstantiation(type, defaultDepAppId);
                    this._withLayoutSubclass = {
                        layout: parsedFormSpec ? { type: "form", parsedFormSpec } : { type: "builtin", name: type },
                    };
                } else if (
                    layoutClass &&
                    layoutClass instanceof pyType &&
                    isTrue(pyIsSubclass(layoutClass, Component))
                ) {
                    delete kwMap["layout"];
                    this._withLayoutSubclass = {
                        layout: { type: "constructor", constructor: layoutClass },
                    };
                } else if (!layoutClass && this.prototype.tp$base?._withLayoutSubclass) {
                    this._withLayoutSubclass = this.prototype.tp$base._withLayoutSubclass;
                } else {
                    throw new Sk.builtin.ValueError("layout= argument to WithLayout must be a subclass of Component");
                }
                const superInit = new pySuper(WithLayout, this).tp$getattr<pyCallable>(s_init_subclass);
                return pyCallOrSuspend(superInit, args, kws);
            },
            $flags: { FastCall: true },
        },
    },

    getsets: {
        layout: {
            $get() {
                return this.$getLayout();
            },
            $set(newLayout) {
                const { pyLayout } = this._withLayout;
                if (pyLayout) {
                    throw new Sk.builtin.ValueError(
                        "Cannot overwrite the 'layout' property of a form after it has been initialised."
                    );
                }
                if (newLayout == null) {
                    throw new Sk.builtin.AttributeError("Cannot delete the 'layout'.");
                }
                if (!newLayout.tp$getattr(s_slots)) {
                    throw new Sk.builtin.ValueError(
                        `A form's 'layout' property must be set to a layout form, not a ${Sk.abstr.typeName(
                            newLayout
                        )} object.`
                    );
                }
                delete this._withLayout.reuseCandidates;
                return this.$associateLayout(newLayout as Component);
            },
        },
        __dict__: Sk.generic.getSetDict, // useful in designer
    },
});
/*!defMethod(_)!2*/ ("Parent class of any form with a layout.");
["__init__"];
/*!defAttr()!1*/ ({ name: "layout", type: "anvil.Component instance", description: "This form's layout." });
/*!defClass(anvil,WithLayout,Component)!*/
initNativeSubclass(WithLayout as ComponentConstructor);
