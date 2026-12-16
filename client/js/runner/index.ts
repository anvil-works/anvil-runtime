import * as b64 from "@runtime/lib/b64";
import { reconstructSerializedMapWithMedia } from "@runtime/modules/_server/deserialize";
import PyDefUtils from "PyDefUtils";
import { pyCallable, pyCallOrSuspend, pyDict, pyNone, pyRuntimeError, pyStr, pyTuple, toJs, toPy } from "../@Sk";
import "../extra-python-modules";
import "../messages";
import * as _jsComponentApi from "./components-in-js/public-api";
import { runClientTests } from "./client-tests";
import { data, setData, SetDataParams } from "./data";
import "./error-handling";
import { setLegacyOptions } from "./legacy-features";
import { setLoading } from "./loading-spinner";
import { logEvent } from "./logging";
import { anvilMod, anvilServerMod, getAnvilErrorInfo, jsObjToKws, reportError } from "./py-util";
import { setupPythonEnvironment } from "./python-environment";
import { warn } from "./warnings";
import { hooks } from "./data";

// Reference BUILD_TIME (injected by rsbuild) to ensure bundle content changes per build
// without affecting runtime behavior. This creates a hidden, non-enumerable marker.
// The presence of BUILD_TIME here guarantees a new content hash on rebuilds.
declare const BUILD_TIME: number;
try {
    Object.defineProperty(window as any, "__anvilRunnerBuild", {
        value: BUILD_TIME,
        configurable: false,
        enumerable: false,
        writable: false,
    });
} catch {
    // Some older browsers reject defineProperty on window; the marker is best-effort.
}

console.log("Loading runner v2");

if (navigator.userAgent.indexOf("Trident/") > -1) {
    //@ts-ignore
    window.isIE = true;
}

// memoiser for module loaders
const memos = {};
//@ts-ignore
window.memoise = (key, fn) => () => memos[key] || (memos[key] = fn());
//@ts-ignore
window.PyDefUtils = PyDefUtils;
// used by webauth.js so needs to be on window
// @ts-ignore
window.b64 = b64;

window.anvilCurrentlyConstructingForms = [];

//@ts-ignore - backwards compatibility
window.setLoading = setLoading;

let lastAppHeight = -1;
function onResize() {
    const newHeight = PyDefUtils.calculateHeight();

    if (newHeight != lastAppHeight) {
        // We really are happy for this to go to any origin. I don't mind people knowing how tall I am.
        window.parent.postMessage(
            {
                fn: "newAppHeight",
                newHeight: newHeight + 50,
            },
            "*"
        );

        lastAppHeight = newHeight;
    }
}

export function hardResize() {
    lastAppHeight = -1;
    onResize();
}

// Load an app, but don't open the main form or module
async function loadApp() {
    setLoading(true, { animate: false });

    // Start watching the DOM for changes, so we can report app height.

    const observer = new MutationObserver(onResize);

    observer.observe($("#appGoesHere")[0], {
        childList: true,
        subtree: true,
    });

    $(window).on("resize", onResize);

    // jQuery 3 migration

    const jQueryDeprecationWarned: { [msg: string]: true } = {};
    //@ts-ignore
    $.migrateWarnings = {
        push: (msg: string) => {
            if (jQueryDeprecationWarned[msg]) return;

            jQueryDeprecationWarned[msg] = true;
            warn(
                "WARNING: This application uses deprecated jQuery 2.2 features. Please see the Javascript console for more details. Error: " +
                    msg,
                {
                    docUrl: "/editor/common-errors#deprecated-jquery-features",
                    docLinkTitle: "How to update deprecated jQuery code",
                }
            );
            logEvent({
                warning: {
                    type: "jquery2-deprecation",
                    msg: msg,
                },
            });
        },
    };

    await setupPythonEnvironment();

    setLoading(false);
}

async function openForm(formName: string | null) {
    if (!formName) {
        throw new pyRuntimeError("This app has no startup form or module. To run this app you need to set one.");
    }

    const formArgs = data.deserializedFormArgs?.map?.(toPy) ?? [];
    const formKwargs = jsObjToKws(data.deserializedFormKwargs);

    const r = await PyDefUtils.callAsync(
        anvilMod.open_form,
        undefined,
        undefined,
        formKwargs,
        new pyStr(formName),
        ...formArgs
    );
    return r;
}

function openMainModule(moduleName: string) {
    const fullName = data.appPackage + "." + moduleName;
    //@ts-ignore
    window.anvilAppMainModule = moduleName;
    // since we import as __main__ portable classes won't work
    return PyDefUtils.asyncToPromise(() =>
        Sk.importModuleInternal_(fullName, false, "__main__", undefined, undefined, false, true)
    ).catch((e) => reportError(e));
}

function printComponents(printId: string, printKey: string) {
    // @ts-ignore
    const outstandingPrintDelayPromises: { [key: string]: { promise } } = (window.outstandingPrintDelayPromises = {});

    return PyDefUtils.asyncToPromise(() => {
        const openForm = anvilMod.open_form as pyCallable;
        const callFn = anvilServerMod.call as pyCallable;
        return Sk.misceval.chain(
            pyCallOrSuspend<pyTuple<[pyTuple, pyDict]>>(callFn, [
                new pyStr("anvil.private.pdf.get_component"),
                new pyStr(printId),
                new pyStr(printKey),
            ]),
            (pyOpenFormTuple) =>
                Sk.misceval.applyOrSuspend(openForm, pyOpenFormTuple.v[1], undefined, [], pyOpenFormTuple.v[0].v),
            () => {
                $("#loadingSpinner").hide();
                console.log(`Print delay promises: ${JSON.stringify(Object.keys(outstandingPrintDelayPromises))}`);
                return Object.values(outstandingPrintDelayPromises).map((d) => d.promise);
            }
        );
    })
        .then((promises) => Promise.all(promises))
        .then(() => {
            // @ts-ignore
            delete window.outstandingPrintDelayPromises;
            console.log("READY_TO_PRINT"); // pdf_renderer.py is waiting for this exact output.
        })
        .catch((e) => {
            let data;
            if (e instanceof Sk.builtin.BaseException) {
                data = {
                    type: getAnvilErrorInfo(e)?.type || e.tp$name,
                    message: toJs(e.args.v[0] || ""),
                    trace: [] as [string, string][],
                };
                if (e.traceback) {
                    for (const t of e.traceback) {
                        data.trace.push([t.filename, t.lineno]);
                    }
                }
            } else {
                data = { message: e.toString(), trace: [] };
            }
            console.log("PRINT_ERROR", JSON.stringify(data));
        })
        .catch((e) => {
            console.log("PRINT_ERROR", JSON.stringify({ type: "UnexpectedError", message: e.toString() }));
        });
}

let appLoaded = false;

async function deserializeStartupData(startupData: any) {
    if (startupData) {
        const { data: deserializedStartupData, args, kwargs } = await reconstructSerializedMapWithMedia(startupData);
        data.appStartupData = toPy(deserializedStartupData);
        data.deserializedFormArgs = args;
        data.deserializedFormKwargs = kwargs;
    } else {
        data.appStartupData = pyNone;
    }
}

// @ts-ignore
window.loadApp = async function (params: SetDataParams) {
    setData(params);
    setLegacyOptions(params.app.runtime_options);

    if (appLoaded) {
        console.log("Rejected duplicate app load");
        return;
    }

    await hooks.beforeLoadApp?.();

    if ("serviceWorker" in navigator) {
        const serviceWorkerParams = new URLSearchParams();
        if (params.inIDE) {
            serviceWorkerParams.set("inIDE", "1");
        }
        try {
            if (
                new URL(window.location.href).searchParams.get("swDebug") === "1" ||
                window.localStorage.getItem("anvil.swDebug") === "1"
            ) {
                serviceWorkerParams.set("swDebug", "1");
            }
        } catch {
            // Storage access can throw in locked-down browser modes.
        }
        const serviceWorkerQuery = serviceWorkerParams.toString();
        navigator.serviceWorker
            .register(`${data.appOrigin}/_/service-worker${serviceWorkerQuery ? `?${serviceWorkerQuery}` : ""}`, {
                scope: `${data.appOrigin}`,
            })
            .catch((error) => {
                console.error("Service worker registration failed:", error);
            });
    }

    await loadApp();
    appLoaded = true;

    if (data.serverParams.consoleMessage) {
        console.log(data.serverParams.consoleMessage);
    }
    await deserializeStartupData(params.appStartupData);

    hooks.onLoadedApp?.();
};

// Entry points will be called by server-generated JS
// @ts-ignore
window.openForm = openForm;
// @ts-ignore
window.openMainModule = openMainModule;
// @ts-ignore
window.printComponents = printComponents;
// @ts-ignore
window.runClientTests = runClientTests;

// Entry points for old (legacy) JS interop API
$(window).on("_anvil-call", function (e, resolve, reject) {
    // @ts-ignore
    const gotElement = " Got " + (this[Symbol.toStringTag] ?? this) + " element.";
    reject(
        new Sk.builtin.RuntimeError(
            "anvil.call() first argument should be a child DOM element of the Form instance you wish to call the function on. " +
                "The DOM element provided has no parent Form instance." +
                gotElement
        )
    );
});

//@ts-ignore
window.anvil = {
    call: function (
        jsThis: HTMLElement | JQuery,
        ...args: [fnName: string, ...args: any[]] /*functionName, arg1, arg2, ... */
    ) {
        const e = $(jsThis);
        if (e.length == 0) {
            console.error(
                "Cannot call anvil function on HTML Panel:",
                jsThis,
                "Did you forget to supply 'this' as the first argument to anvil.call?"
            );
        } else {
            return new Promise(function (resolve, reject) {
                $(jsThis).trigger("_anvil-call", [resolve, reject].concat(args));
            });
        }
    },
    _jsComponentApi,
    _loadAppAfter: [] as Promise<any>[],
    deferLoad() {
        let r;
        // @ts-ignore
        window.anvil._loadAppAfter.push(
            new Promise((resolve, reject) => {
                r = resolve;
            })
        );
        return r;
    },
};

/*
 * TO TEST:
 *
 *  - Methods: get_url_hash, set_url_hash
 *  - Form Template generated class: init_components, add_component, clear, __getattr__
 *
 */
