import type { SkulptRuntime, TestEvent } from "@anvil-works/skulpt-pytest";
import { createTestEventSender } from "@runtime/modules/_server/test-events";
import PyDefUtils from "PyDefUtils";
import { pyCallable, pyCallOrSuspend, pyStr, toJs } from "@Sk";
import { isClientTestMode, setClientTestMode } from "./client-test-state";
import { data } from "./data";
import { setLoading } from "./loading-spinner";
import { flushLog } from "./logging";
import { anvilServerMod, getAnvilErrorInfo } from "./py-util";

export { isClientTestMode };

export interface ClientTestRunOptions {
    selection?: {
        test_targets?: string[];
        keyword_expression?: string;
    };
    collect_only?: boolean;
}

export interface ClientTestRunPayload {
    run_id: string;
    files: Record<string, string>;
    options?: ClientTestRunOptions;
}

async function fetchClientTestRun(token: string): Promise<ClientTestRunPayload> {
    const result = await PyDefUtils.asyncToPromise(() => {
        const callFn = anvilServerMod.call as pyCallable;
        return pyCallOrSuspend(callFn, [
            new pyStr("anvil.private.testing.get_client_test_run"),
            new pyStr(token),
        ]);
    });
    return toJs(result) as ClientTestRunPayload;
}

function formatRunnerError(error: unknown): { type: string; message: string; traceback?: string } {
    if (typeof Sk !== "undefined" && error instanceof Sk.builtin.BaseException) {
        const info = getAnvilErrorInfo(error);
        const type = info?.type || error.tp$name || "Exception";
        const message =
            (error.args?.v?.[0] !== undefined ? String(toJs(error.args.v[0])) : undefined) ||
            info?.message ||
            String(error);
        const traceback = error.traceback?.length
            ? error.traceback.map((t) => `  File "${t.filename}", line ${t.lineno}`).join("\n")
            : undefined;
        return traceback ? { type, message, traceback } : { type, message };
    }
    if (error instanceof Error) {
        return error.stack
            ? { type: error.name || "Error", message: error.message || String(error), traceback: error.stack }
            : { type: error.name || "Error", message: error.message || String(error) };
    }
    return { type: "Error", message: String(error) };
}

/**
 * Boot entry point invoked by /_/run-client-tests.
 * Fetches the run's test files, lazy-loads skulpt-pytest, and streams TestEvents over the runtime WS/HTTP.
 * If `bootError` is provided (from a failed `loadApp` / `_loadAppAfter`), reports it immediately.
 */
export async function runClientTests(token: string, bootError?: unknown): Promise<void> {
    setClientTestMode(true);
    const sender = createTestEventSender(token);
    let sawComplete = false;

    const emitEvent = (event: TestEvent) => {
        if (event.type === "test_run_update" && event.status === "complete") {
            sawComplete = true;
        }
        // Individual rejections are tracked by the sender and surfaced when flush() settles.
        void sender.enqueue(event).catch(() => {});
    };

    try {
        setLoading(false);
        if (bootError !== undefined) {
            throw bootError;
        }
        const { files, options } = await fetchClientTestRun(token);
        const { runTests } = await import("@anvil-works/skulpt-pytest");
        const targets = options?.selection?.test_targets;
        const keywordExpression = options?.selection?.keyword_expression;
        const collectOnly = options?.collect_only;
        await runTests(Sk as unknown as SkulptRuntime, {
            files,
            ...(targets?.length ? { targets } : {}),
            ...(keywordExpression ? { keywordExpression } : {}),
            ...(collectOnly ? { collectOnly: true } : {}),
            onEvent: emitEvent,
        });

        if (!sawComplete) {
            emitEvent({
                type: "test_run_update",
                status: "complete",
                exit_code: "INTERNAL_ERROR",
                error: {
                    type: "RuntimeError",
                    message: "Client test runner finished without reporting completion",
                },
            });
        }
    } catch (error) {
        if (!sawComplete) {
            emitEvent({
                type: "test_run_update",
                status: "complete",
                exit_code: "INTERNAL_ERROR",
                error: formatRunnerError(error),
            });
        }
    } finally {
        try {
            // Flush any buffered client_print chunk to the App Log before the runner completes and closes.
            try {
                flushLog();
            } catch {}
            // Signal end-of-stdout on the same FIFO postMessage channel so the parent IDE does not unmount
            // a hidden runner iframe before receiving trailing pytest summary lines.
            const clientTestIdeOrigin = data.serverParams?.clientTestIdeOrigin;
            if (typeof clientTestIdeOrigin === "string" && clientTestIdeOrigin && window.parent !== window) {
                try {
                    window.parent.postMessage({ fn: "clientTestStdoutEnd" }, clientTestIdeOrigin);
                } catch {}
            }
            await sender.flush();
        } finally {
            setLoading(false);
            setClientTestMode(false);
        }
    }
}
