import { anvilAppOnline } from "@runtime/app_online";
import { defer } from "@runtime/utils";
import { signalConnectionState } from "./connection-state";
import { diagnosticData, diagnosticEvent } from "./diagnostics";
import { handleMessage } from "./handlers";
import { Profile } from "./profile";
import { getNumOutstandingRequests, incHeartbeatCount, outstandingRequests } from "./rpc";
import { rejectPendingTestEventsForSocket } from "./test-events";

export let websocket: Promise<AnvilWebSocket> | null = null; // Promise of a WebSocket

declare global {
    interface Window {
        anvilWebsocket?: WebSocket;
    }
}

const KEEP_ALIVE_DATA = {
    type: "CALL",
    id: "client-keepalive-",
    command: "anvil.private.echo",
    args: ["keep-alive"],
    kwargs: {},
} as const;

const HEARTBEAT_INTERVAL = 5000;
const RESPONSE_TIMEOUT_WHEN_IDLE = 5000;

const getWebSocketEndpoint = () => {
    const base = window.anvilAppOrigin.replace(/^http/, "ws");
    return `${base}/_/ws/${window.anvilParams.accessKey || ""}?_anvil_session=${window.anvilSessionToken}`;
};

let firstSendFail = true;

export class WebsocketFallback extends Error {}

export class AnvilWebSocket extends WebSocket {
    send(data: string | ArrayBuffer | Blob | ArrayBufferView<ArrayBuffer>) {
        try {
            super.send(data);
        } catch (e) {
            if (firstSendFail) {
                throw new WebsocketFallback("use HTTP");
            }
            throw e;
        }
        firstSendFail = false;
    }
}

export function connect(profile?: Profile): Promise<AnvilWebSocket> {
    // return promise of a WebSocket
    if (websocket != null) return websocket;

    const connectedProfile = profile?.append("Connect websocket");
    const deferred = defer<AnvilWebSocket>();

    websocket = deferred.promise;

    const ws = new AnvilWebSocket(getWebSocketEndpoint());
    window.anvilWebsocket = ws;
    let finished = false;
    let heartbeatIntervalDispose = () => {};
    let responseTimeout: ReturnType<typeof setTimeout> | undefined;

    const clearResponseTimeout = () => {
        clearTimeout(responseTimeout);
        responseTimeout = undefined;
    };

    ws.onopen = () => {
        diagnosticEvent("connected");
        signalConnectionState("connected");
        connectedProfile?.end();
        // Start keepalive heartbeat
        const heartbeatId = setInterval(heartbeat, HEARTBEAT_INTERVAL);
        heartbeatIntervalDispose = () => clearInterval(heartbeatId);
        deferred.resolve(ws);
    };

    const onclose = (evt: any) => {
        // A locally failed socket can report error/close after its replacement is open.
        if (finished) return;
        finished = true;
        signalConnectionState("lost");
        // Stop keepalive heartbeat
        heartbeatIntervalDispose();
        clearResponseTimeout();
        if (websocket === deferred.promise) {
            websocket = null;
        }
        deferred.reject(evt);
        // we might be offline but we don't know
        anvilAppOnline.fetchStatus(false);
        // Let all outstanding requests (on the closed websocket) know that they should either retry or fail
        for (const i in outstandingRequests) {
            if (outstandingRequests[i].ws == evt.target || outstandingRequests[i].ws == null) {
                outstandingRequests[i].onerror(evt);
            }
        }
        rejectPendingTestEventsForSocket(evt.target, evt);
    };

    const reconnectIfIdle = (message: string) => {
        // A call may have started since the probe was sent. Leave its transport
        // alone so TCP can recover and deliver the original result.
        if (finished || getNumOutstandingRequests() > 0) return;
        diagnosticEvent("timeout");
        // Release the cached socket immediately; its close handshake may take minutes.
        onclose({ target: ws, message });
        ws.close();
        void connect().catch(() => {
            // A failed opening handshake is reported normally; a later call can try again.
        });
    };

    // Send a heartbeat every 5s no matter what. Consider the websocket dead if we
    // don't get a response within 5s and we're idle. If there are outstanding
    // requests, give them as long as possible to return - rely on the TCP socket
    // eventually closing to clean things up in that case.
    const heartbeat = () => {
        if (finished) return;
        if (getNumOutstandingRequests() === 0 && responseTimeout === undefined) {
            responseTimeout = setTimeout(() => {
                responseTimeout = undefined;
                reconnectIfIdle("WebSocket keepalive timed out");
            }, RESPONSE_TIMEOUT_WHEN_IDLE);
        }
        try {
            ws.send(JSON.stringify({ ...KEEP_ALIVE_DATA, id: "client-keepalive-" + incHeartbeatCount() }));
        } catch (e) {
            console.error("Failed to send client keepalive.", e);
            reconnectIfIdle("Failed to send WebSocket keepalive");
        }
    };

    ws.onclose = (evt) => {
        diagnosticEvent("closed");
        console.log("WebSocket closed", evt);
        onclose(evt);
    };

    ws.onerror = (evt) => {
        diagnosticEvent("error");
        console.log("WebSocket error", evt);
        onclose(evt);
    };

    ws.onmessage = (e) => {
        if (finished) return;
        // Any incoming traffic proves transport liveness, including keepalive replies.
        clearResponseTimeout();
        anvilAppOnline.updateStatus(true);
        diagnosticData.nReceived++;
        handleMessage(e.data);
    };

    return deferred.promise;
}
