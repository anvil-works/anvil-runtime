import { generateUUID } from "@runtime/utils";
import { sendHttpJson } from "./http";
import { connect, WebsocketFallback } from "./websocket";

export interface TestEventAck {
    type?: "CLIENT_TEST_EVENT_ACK";
    id?: string;
    ok?: boolean;
    seqno?: number;
    error?: string;
}

interface PendingAck {
    ws: WebSocket;
    resolve: (ack: TestEventAck) => void;
    reject: (reason: unknown) => void;
    timeoutId: ReturnType<typeof setTimeout>;
}

const pendingAcks = new Map<string, PendingAck>();

export function handleTestEventAck(ack: TestEventAck): void {
    const id = ack.id;
    if (!id) return;
    const pending = pendingAcks.get(id);
    if (!pending) return;
    pendingAcks.delete(id);
    clearTimeout(pending.timeoutId);
    pending.resolve(ack);
}

export function rejectPendingTestEventsForSocket(ws: WebSocket | null, reason: unknown): void {
    for (const [id, pending] of pendingAcks.entries()) {
        if (ws == null || pending.ws === ws) {
            pendingAcks.delete(id);
            clearTimeout(pending.timeoutId);
            pending.reject(reason);
        }
    }
}

export interface TestEventSender {
    enqueue(event: unknown): Promise<void>;
    flush(): Promise<void>;
}

const DEFAULT_ACK_TIMEOUT_MS = 30_000;

function isTestEventAck(value: unknown): value is TestEventAck {
    return (
        typeof value === "object" && value !== null && (value as { type?: unknown }).type === "CLIENT_TEST_EVENT_ACK"
    );
}

async function sendTestEventHttp(payload: Record<string, unknown>): Promise<TestEventAck | void> {
    const messages = await sendHttpJson(payload);
    let ack: TestEventAck | undefined;
    for (const raw of messages) {
        if (typeof raw === "string") {
            const parsed: unknown = JSON.parse(raw);
            if (isTestEventAck(parsed)) {
                ack = parsed;
            }
        }
    }
    return ack;
}

function shouldUseHttpOnly(): boolean {
    return !!(typeof window !== "undefined" && (window.anvilParams?.isCrawler || window.anvilForceRpcHttp));
}

/**
 * Sends client-test progress events sequentially over the runtime WebSocket, falling back to
 * /_/server-call-http if WebSockets are unavailable or drop before acknowledgement.
 */
export function createTestEventSender(token: string): TestEventSender {
    let httpFallback = shouldUseHttpOnly();
    let tail: Promise<void> = Promise.resolve();

    function waitForAck(id: string, ws: WebSocket): Promise<TestEventAck> {
        return new Promise<TestEventAck>((resolve, reject) => {
            const timeoutId = setTimeout(() => {
                if (pendingAcks.delete(id)) {
                    reject(new Error(`Timed out waiting for CLIENT_TEST_EVENT_ACK (${id})`));
                }
            }, DEFAULT_ACK_TIMEOUT_MS);
            pendingAcks.set(id, { ws, resolve, reject, timeoutId });
        });
    }

    function clearPendingAck(id: string): void {
        const pending = pendingAcks.get(id);
        if (pending) {
            pendingAcks.delete(id);
            clearTimeout(pending.timeoutId);
        }
    }

    async function sendOverWebSocket(id: string, payload: Record<string, unknown>): Promise<TestEventAck> {
        let ws: WebSocket;
        try {
            ws = await connect();
        } catch (e) {
            // WebSocket connection itself failed (e.g. blocked by proxy/firewall); stick to HTTP for this run.
            httpFallback = true;
            throw e;
        }
        const ackPromise = waitForAck(id, ws);
        try {
            ws.send(JSON.stringify(payload));
            return await ackPromise;
        } catch (e) {
            if (e instanceof WebsocketFallback) {
                httpFallback = true;
            }
            throw e;
        } finally {
            clearPendingAck(id);
        }
    }

    let firstError: Error | null = null;

    async function sendOne(event: unknown): Promise<void> {
        const id = `test-evt-${generateUUID()}`;
        const payload = {
            type: "CLIENT_TEST_EVENT",
            id,
            token,
            test_event: event,
        };

        if (!httpFallback) {
            let ack: TestEventAck | undefined;
            let transportError: unknown;
            try {
                ack = await sendOverWebSocket(id, payload);
            } catch (e) {
                transportError = e;
                console.warn("WebSocket CLIENT_TEST_EVENT failed; retrying via HTTP:", e);
            }
            if (!transportError) {
                if (ack?.ok === true) {
                    return;
                }
                const err = new Error(
                    `Server rejected CLIENT_TEST_EVENT: ${ack?.error || "missing positive acknowledgement"}`
                );
                console.error(err.message);
                throw err;
            }
        }

        let ack: TestEventAck | void;
        try {
            ack = await sendTestEventHttp(payload);
        } catch (e) {
            const err =
                e instanceof Error
                    ? new Error(`Failed to deliver CLIENT_TEST_EVENT via HTTP: ${e.message}`)
                    : new Error(`Failed to deliver CLIENT_TEST_EVENT via HTTP: ${String(e)}`);
            console.error(err.message, e);
            throw err;
        }
        if (ack?.ok !== true) {
            const err = new Error(
                `Server rejected CLIENT_TEST_EVENT (HTTP): ${ack?.error || "missing positive acknowledgement"}`
            );
            console.error(err.message);
            throw err;
        }
    }

    return {
        enqueue(event: unknown): Promise<void> {
            const next = tail.then(() => sendOne(event));
            tail = next.catch((e) => {
                if (!firstError) {
                    firstError = e instanceof Error ? e : new Error(String(e));
                }
            });
            return next;
        },
        async flush(): Promise<void> {
            await tail;
            if (firstError) {
                throw firstError;
            }
        },
    };
}
