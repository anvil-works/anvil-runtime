import {
    Suspension,
    chainOrSuspend,
    pyAttributeError,
    pyCallOrSuspend,
    pyCallable,
    pyFalse,
    pyFunc,
    pyImport,
    pyModule,
    pyNone,
    pyObject,
    pyRuntimeError,
    pyStr,
    pyTypeError,
} from "@Sk";
import { Component, notifyComponentMounted, notifyComponentUnmounted } from "@runtime/components/Component";
import { validateChild } from "@runtime/components/Container";
import { hooks, topLevelForms } from "@runtime/runner/data";
import { funcFastCall, pyTryFinally } from "@runtime/runner/py-util";
import { createLayoutReuse } from "@runtime/runner/python-objects";
import { warn } from "@runtime/runner/warnings";

function isComponent(value: unknown): value is Component {
    return value != null && typeof value === "object" && "anvil$hooks" in value;
}

export function createOpenFormFunctions() {
    let appPlaceHolder: HTMLElement | null = document.getElementById("appGoesHere");

    function getAppPlaceHolder(): HTMLElement {
        appPlaceHolder ??= document.getElementById("appGoesHere");
        if (appPlaceHolder === null) {
            throw new Error("Missing app placeholder element");
        }
        return appPlaceHolder;
    }

    function clearPlaceHolder() {
        const appPlaceHolder = getAppPlaceHolder();
        while (appPlaceHolder.lastChild) {
            appPlaceHolder.removeChild(appPlaceHolder.lastChild);
        }
    }

    function assertOpenFormIsComponent(pyForm: pyObject): asserts pyForm is Component {
        if (!isComponent(pyForm)) {
            throw new pyTypeError(
                `Attempting to open a form which is not an anvil component, (got type ${pyForm?.tp$name})`
            );
        }
    }

    function openFormInstance(pyForm: pyObject): pyObject | Suspension {
        assertOpenFormIsComponent(pyForm);

        if (pyForm !== topLevelForms.openForm) {
            // it's ok to call open_form on the same form
            validateChild(pyForm, "open_form");
        }

        const oldForm = topLevelForms.openForm;
        // Keep the old DOM attached while the incoming form might reuse outgoing layouts.
        // Reuse is decided lazily as setupDom() reads each .layout, so even an unrelated
        // incoming layout leaves the old page attached until we mount the new root or
        // fail without reusing anything.
        const layoutReuse = createLayoutReuse(pyForm, oldForm);
        let oldDomAttached = Boolean(layoutReuse);
        if (!layoutReuse) {
            clearPlaceHolder();
        }

        const fns: ((previous?: pyObject) => pyObject | Suspension)[] = [];
        if (oldForm) {
            fns.push(() => notifyComponentUnmounted(oldForm, true));
            topLevelForms.openForm = null;
            fns.push(() => {
                if (topLevelForms.openForm !== null) {
                    warn(
                        "Warning: You are likely calling 'open_form()' from inside the hide event of the outgoing form (or from one of its components). This may not be what you want."
                    );
                }
                return pyNone;
            });
        }

        if (layoutReuse) {
            fns.push(() => {
                // Offer only after hide, so a hide handler that reads the incoming layout constructs
                // a new one rather than taking a layout that is still being hidden. If it did,
                // nothing will be reused: remove the old DOM before that layout's setup can
                // suspend or fail.
                if (!layoutReuse.offerToIncoming()) {
                    clearPlaceHolder();
                    oldDomAttached = false;
                }
                return pyNone;
            });
        }

        // The first .layout read during setup takes an offered layout or constructs one.
        fns.push(() => chainOrSuspend(pyForm.anvil$hooks.setupDom(), () => pyNone));

        fns.push(() => {
            layoutReuse?.dispose();
            const domElement = pyForm.anvil$hooks.domElement;
            if (domElement == null) {
                throw new pyRuntimeError("Form DOM element was not created");
            }
            const appPlaceHolder = getAppPlaceHolder();
            // Appending an already attached layout would detach it and reset DOM state.
            if (domElement.parentNode !== appPlaceHolder) {
                clearPlaceHolder();
                appPlaceHolder.appendChild(domElement);
            }
            oldDomAttached = false;
            topLevelForms.openForm = pyForm;
            return notifyComponentMounted(pyForm, true);
        });

        fns.push(() => {
            // For what ever reason, this imported at the top prevents the ide iframe from loading sometimes
            // TODO - figure out why and fix it
            // for leave it here for now
            // if you change this - try opening m3 in the designer, any component fails
            hooks.onOpenedForm?.();
            return pyNone;
        });

        fns.push(() => pyForm);

        return pyTryFinally(
            () => chainOrSuspend(null, ...fns),
            () => {
                if (!layoutReuse) return;
                layoutReuse.dispose();
                // If navigation failed before mounting the new form and nothing was reused,
                // clear the hidden outgoing DOM that we kept attached during setup.
                if (oldDomAttached && !layoutReuse.layoutTaken) {
                    clearPlaceHolder();
                }
            }
        );
    }

    let openFormCall = 0;
    const INFLIGHT_FORM_IMPORTS = new Map<string, pyObject | Suspension>();

    const openForm = funcFastCall(function (args, rawKwargs) {
        const [pyForm, ...formArgs] = args;
        const thisFormCall = ++openFormCall;

        if (pyForm === undefined) {
            throw new pyTypeError("anvil.open_form() requires an argument");
        }

        if (!(pyForm instanceof pyStr)) {
            return openFormInstance(pyForm);
        }

        const formName = pyForm.toString();

        return chainOrSuspend(
            pyTryFinally(
                () => {
                    const moduleDict: Record<string, pyObject> = {
                        __package__: new pyStr(window.anvilAppMainPackage),
                    };
                    // This prevents multiple imports of the same form
                    // If the module is slow to load, multiple inflight imports can result in false positive circular import errors
                    // This probably needs addressing in Skulpt
                    // but it's not obvious how to distinguish between a circular import (that suspends)
                    // and multiple imports of the same slow module resulting from user interaction, say a button click handler
                    if (INFLIGHT_FORM_IMPORTS.has(formName)) {
                        return INFLIGHT_FORM_IMPORTS.get(formName);
                    }
                    const rv = pyImport(formName, moduleDict, {}, [], -1);
                    INFLIGHT_FORM_IMPORTS.set(formName, rv);
                    return rv;
                },
                () => {
                    INFLIGHT_FORM_IMPORTS.delete(formName);
                }
            ),
            () => {
                const leafName = formName.split(".").pop()!;
                const modName = new pyStr(window.anvilAppMainPackage + "." + formName);
                let pyFormMod: pyModule;
                try {
                    pyFormMod = Sk.sysmodules.mp$subscript(modName);
                } catch {
                    pyFormMod = Sk.sysmodules.mp$subscript(pyForm);
                }

                const formConstructor = pyFormMod.$d[leafName];

                if (!formConstructor) {
                    throw new pyAttributeError(
                        '"' + formName + '" module does not contain a class called "' + leafName + '"'
                    );
                }

                return pyCallOrSuspend(formConstructor, formArgs, rawKwargs);
            },
            (pyForm: pyObject) => {
                if (thisFormCall !== openFormCall) {
                    // during instantiation of a form, another call to open_form() is made
                    // this either happened during the __init__ method of constructing the form
                    // or some external event like browser back/forward, or clicking a button
                    assertOpenFormIsComponent(pyForm);
                    return pyForm;
                } else {
                    return openFormInstance(pyForm);
                }
            }
        );
    });

    const getOpenForm = new pyFunc(function () {
        return topLevelForms.openForm || pyNone;
    });

    const isServerSide = new pyFunc(function () {
        return pyFalse;
    });

    return { openForm, getOpenForm, isServerSide };
}
