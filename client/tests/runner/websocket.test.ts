import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";

// Keep RPC queuing and connection management real; replace Python marshalling and the network.
rstest.mock("@runtime/utils", () => {
    let id = 0;
    return {
        generateUUID: () => `request-${id++}`,
        globalSuppressLoading: { value: 0 },
        defer: () => {
            let resolve: (value?: unknown) => void;
            let reject: (error: unknown) => void;
            const promise = new Promise((res, rej) => {
                resolve = res;
                reject = rej;
            });
            return { promise, resolve: resolve!, reject: reject! };
        },
    };
});
rstest.mock("@runtime/runner/py-util", () => ({ anvilServerMod: { AppOfflineError: Error } }));
rstest.mock("@Sk", () => ({
    pyStr: String,
    pyRuntimeError: Error,
    promiseToSuspension: (promise: Promise<unknown>) => ({ data: { promise } }),
}));
rstest.mock("PyDefUtils", () => ({
    default: {
        keywordArrayToHashMap: () => ({}),
        pyCall: (cls: typeof Error, args: [string]) => new cls(...args),
    },
}));
rstest.mock("../../js/modules/_server/serialize", () => ({
    serialize: (call: object, _id: string, options: { commandOrMethod: string }) => ({
        ...call,
        command: options.commandOrMethod,
        objects: [],
    }),
}));
rstest.mock("../../js/modules/_server/http", () => ({
    doHttpCall: rstest.fn(),
    executeCallHttp: rstest.fn(),
}));
rstest.mock("../../js/modules/_server/handlers", () => ({ handleMessage: rstest.fn() }));
rstest.mock("@runtime/app_online", () => ({
    anvilAppOnline: {
        fetchStatus: rstest.fn(),
        updateStatus: rstest.fn(),
    },
}));

let sockets: TestSocket[];
class TestSocket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    bufferedAmount = 0;
    sent: { id: string; command: string }[] = [];
    replyToKeepalives = false;
    onopen?: () => void;
    onclose?: (event: object) => void;
    onerror?: (event: object) => void;
    onmessage?: (event: { data: string }) => void;
    constructor(readonly url: string) {
        sockets.push(this);
    }
    open() {
        this.readyState = 1;
        this.onopen?.();
    }
    send(data: string) {
        if (this.readyState !== 1) throw new Error("Socket is not open");
        const message = JSON.parse(data);
        this.sent.push(message);
        if (this.replyToKeepalives && message.id.startsWith("client-keepalive-")) {
            setTimeout(() => this.receive({ id: message.id, response: "keep-alive" }), 1);
        }
    }
    receive(data: object) {
        this.onmessage?.({ data: JSON.stringify(data) });
    }
    // Deliberately don't emit close: a network black hole may never finish the handshake.
    close() {
        this.readyState = 2;
    }
    closed() {
        this.readyState = 3;
        this.onclose?.({ target: this, code: 1006 });
    }
}

let rpc: typeof import("../../js/modules/_server/rpc");
let connection: typeof import("../../js/modules/_server/websocket");
let states: string[];
const advance = (ms: number) => rstest.advanceTimersByTimeAsync(ms);
function call(command: string): Promise<{ value?: unknown; error?: Error }> {
    const suspension = rpc.doRpcCall([], [], command);
    const data = suspension.data as unknown as { promise: Promise<unknown> };
    return data.promise.then(
        (value) => ({ value }),
        (error) => ({ error })
    );
}

beforeEach(async () => {
    rstest.resetModules();
    rstest.useFakeTimers();
    sockets = [];
    states = [];
    rstest.stubGlobal("WebSocket", TestSocket);
    rstest.stubGlobal("window", {
        anvilAppOrigin: "https://test.invalid",
        anvilParams: {},
        anvilSessionToken: "test",
        setLoading: rstest.fn(),
    });
    rstest.spyOn(console, "debug").mockImplementation(() => {});
    rstest.spyOn(console, "log").mockImplementation(() => {});
    rstest.spyOn(console, "error").mockImplementation(() => {});
    rpc = await import("../../js/modules/_server/rpc");
    connection = await import("../../js/modules/_server/websocket");
    const { setOnConnectionState } = await import("../../js/modules/_server/connection-state");
    setOnConnectionState((state) => states.push(state));
});
afterEach(() => {
    for (const socket of sockets) socket.closed();
    rstest.useRealTimers();
    rstest.unstubAllGlobals();
    rstest.restoreAllMocks();
});

it("preserves a silent outstanding RPC until the browser closes its socket, without replaying it", async () => {
    const first = call("first");
    await advance(0);
    const old = sockets[0];
    old.open();
    await advance(1);
    const queued = call("queued");
    await advance(0);
    expect(old.sent.map((m) => m.command)).toEqual(["first"]);

    await advance(90_000);
    expect(old.readyState).toBe(TestSocket.OPEN);
    expect(sockets).toHaveLength(1);
    expect(Object.values(rpc.outstandingRequests)).toHaveLength(1);
    old.closed();
    await advance(0);
    expect((await first).error).toBeInstanceOf(Error);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    sockets[1].replyToKeepalives = true;
    await advance(1);
    expect(sockets[1].sent.map((m) => m.command)).toEqual(["queued"]);

    // Late notifications and even messages from the old socket must not fail the replacement's calls.
    old.closed();
    old.onerror?.({ target: old, type: "error" });
    old.receive({ id: "late" });
    await advance(30_000);
    expect(states).toEqual(["connected", "lost", "connected"]);
    expect(Object.values(rpc.outstandingRequests)).toHaveLength(1);
    sockets[1].closed();
    expect((await queued).error).toBeInstanceOf(Error);
});

it("reconnects an idle socket after five seconds without a keepalive reply, before a browser close", async () => {
    const connected = connection.connect();
    sockets[0].open();
    await connected;
    await advance(5_000);
    expect(sockets[0].sent).toHaveLength(1);
    await advance(4_999);
    expect(sockets).toHaveLength(1);
    await advance(1);
    expect(sockets[0].readyState).toBe(TestSocket.CLOSING);
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    expect(await connection.connect()).toBe(sockets[1]);
});

it("does not expire an idle probe if an RPC starts before its deadline", async () => {
    const connected = connection.connect();
    sockets[0].open();
    await connected;
    await advance(5_000);
    const result = call("started-during-probe");
    await advance(5_000);
    expect(sockets[0].sent.filter((m) => m.command === "anvil.private.echo")).toHaveLength(2);
    await advance(25_000);
    expect(sockets).toHaveLength(1);
    expect(states).toEqual(["connected"]);
    sockets[0].closed();
    await result;
});

it("starts enforcing idle deadlines again once the outstanding call completes", async () => {
    const result = call("slow");
    await advance(0);
    sockets[0].open();
    await advance(30_001);
    expect(sockets).toHaveLength(1);
    const request = Object.values(rpc.outstandingRequests)[0];
    rpc.deleteOutstandingRequest(request.id);
    request.deferred.resolve("done");
    await result;
    await advance(10_000);
    expect(sockets[0].readyState).toBe(TestSocket.CLOSING);
    expect(sockets).toHaveLength(2);
});

it("keeps a long-running RPC alive on echo replies, with only the five-second keepalive", async () => {
    const result = call("slow");
    await advance(0);
    const socket = sockets[0];
    socket.replyToKeepalives = true;
    socket.open();
    await advance(90_002);
    expect(socket.sent.filter((m) => m.command === "anvil.private.echo")).toHaveLength(18);
    expect(states).toEqual(["connected"]);
    expect(Object.values(rpc.outstandingRequests)).toHaveLength(1);
    socket.closed();
    await result;
});

it("accepts ordinary incoming traffic as proof of liveness", async () => {
    const connected = connection.connect();
    sockets[0].open();
    await connected;
    for (let i = 0; i < 8; i++) {
        await advance(4_000);
        sockets[0].receive({ output: "still running" });
    }
    expect(states).toEqual(["connected"]);
});

it("reconnects on the first overdue idle timeout after browser suspension", async () => {
    const connected = connection.connect();
    sockets[0].open();
    await connected;
    await advance(5_000);
    rstest.setSystemTime(Date.now() + 10 * 60_000);
    await advance(5_000);
    expect(states).toEqual(["connected", "lost"]);
    expect(sockets).toHaveLength(2);
});

