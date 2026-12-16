import { afterEach, beforeEach, expect, it, rstest } from "@rstest/core";
import type { SkulptRuntime, TestEvent } from "@anvil-works/skulpt-pytest";

class MockWebsocketFallback extends Error {}

rstest.mock("@runtime/modules/_server/websocket", () => ({
    WebsocketFallback: MockWebsocketFallback,
    connect: rstest.fn(),
}));
rstest.mock("@runtime/modules/_server/http", () => ({
    sendHttpJson: rstest.fn(),
}));
rstest.mock("@anvil-works/skulpt-pytest", () => ({
    runTests: rstest.fn(),
}));
rstest.doMock("@Sk", () => ({
    pyCallOrSuspend: rstest.fn((_fn: unknown, args: unknown[]) => args),
    pyStr: class {
        constructor(public v: string) {}
    },
    toJs: (v: unknown) => v,
}));
rstest.mock("PyDefUtils", () => ({
    default: { asyncToPromise: rstest.fn() },
}));
const mockData: { serverParams?: { clientTestIdeOrigin?: string } } = { serverParams: {} };
rstest.mock("@runtime/runner/data", () => ({
    data: mockData,
}));
rstest.mock("@runtime/runner/loading-spinner", () => ({
    setLoading: rstest.fn(),
}));
rstest.mock("@runtime/runner/logging", () => ({
    flushLog: rstest.fn(),
}));
rstest.mock("@runtime/runner/py-util", () => ({
    anvilServerMod: { call: rstest.fn() },
    getAnvilErrorInfo: () => undefined,
}));

const wsMod = await import("@runtime/modules/_server/websocket");
const httpMod = await import("@runtime/modules/_server/http");
const skulptPytestMod = await import("@anvil-works/skulpt-pytest");
const pyDefUtilsMod = await import("PyDefUtils");
const loggingMod = await import("@runtime/runner/logging");
const mockConnect = wsMod.connect as unknown as ReturnType<typeof rstest.fn>;
const mockSendHttpJson = httpMod.sendHttpJson as unknown as ReturnType<typeof rstest.fn>;
const mockRunTests = skulptPytestMod.runTests as unknown as ReturnType<typeof rstest.fn>;
const mockAsyncToPromise = pyDefUtilsMod.default.asyncToPromise as unknown as ReturnType<typeof rstest.fn>;
const mockFlushLog = loggingMod.flushLog as unknown as ReturnType<typeof rstest.fn>;
const {
    createTestEventSender,
    handleTestEventAck,
    rejectPendingTestEventsForSocket,
} = await import("@runtime/modules/_server/test-events");
const { isClientTestMode, runClientTests } = await import("@runtime/runner/client-tests");

beforeEach(() => {
    rstest.clearAllMocks();
    mockData.serverParams = {};
});

afterEach(() => {
    rstest.unstubAllGlobals();
    rejectPendingTestEventsForSocket(null, new Error("cleanup"));
});

it("sends CLIENT_TEST_EVENT messages sequentially over WebSocket and waits for CLIENT_TEST_EVENT_ACK", async () => {
    const sent: Record<string, unknown>[] = [];
    const ackCallbacks: (() => void)[] = [];
    const fakeWs = {
        send(raw: string) {
            const parsed = JSON.parse(raw);
            sent.push(parsed);
            ackCallbacks.push(() => handleTestEventAck({ type: "CLIENT_TEST_EVENT_ACK", id: parsed.id, ok: true }));
        },
    } as unknown as WebSocket;
    mockConnect.mockResolvedValue(fakeWs);

    const sender = createTestEventSender("tok-1");

    const p1 = sender.enqueue({ type: "test_run_update", status: "collecting_tests" });
    const p2 = sender.enqueue({ type: "test_run_update", status: "complete", exit_code: "OK" });

    // Flush microtasks for the first event to be sent; the second must wait for the first ack.
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
        type: "CLIENT_TEST_EVENT",
        token: "tok-1",
        test_event: { type: "test_run_update", status: "collecting_tests" },
    });

    ackCallbacks.shift()!();
    await p1;
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
        type: "CLIENT_TEST_EVENT",
        token: "tok-1",
        test_event: { type: "test_run_update", status: "complete", exit_code: "OK" },
    });

    ackCallbacks.shift()!();
    await p2;
    await sender.flush();
});

it("falls back permanently to HTTP when connect() fails without losing events", async () => {
    const httpSent: Record<string, unknown>[] = [];
    mockConnect.mockRejectedValue(new Error("WebSocket blocked"));
    mockSendHttpJson.mockImplementation(async (payload: Record<string, unknown>) => {
        httpSent.push(payload);
        return [JSON.stringify({ type: "CLIENT_TEST_EVENT_ACK", id: payload.id, ok: true })];
    });

    const sender = createTestEventSender("tok-http-connect");

    await sender.enqueue({ type: "test_run_update", status: "collecting_tests" });
    await sender.enqueue({ type: "test_run_update", status: "complete" });
    await sender.flush();

    expect(wsMod.connect).toHaveBeenCalledTimes(1);
    expect(httpSent).toHaveLength(2);
    expect(httpSent[0].token).toBe("tok-http-connect");
    expect(httpSent[1].token).toBe("tok-http-connect");
});

it("falls back permanently to HTTP on WebsocketFallback without losing events", async () => {
    const httpSent: Record<string, unknown>[] = [];
    mockConnect.mockResolvedValue({
        send() {
            throw new MockWebsocketFallback("use HTTP");
        },
    } as unknown as WebSocket);
    mockSendHttpJson.mockImplementation(async (payload: Record<string, unknown>) => {
        httpSent.push(payload);
        return [JSON.stringify({ type: "CLIENT_TEST_EVENT_ACK", id: payload.id, ok: true })];
    });

    const sender = createTestEventSender("tok-http");

    await sender.enqueue({ type: "test_run_update", status: "collecting_tests" });
    await sender.enqueue({ type: "test_run_update", status: "complete" });
    await sender.flush();

    expect(wsMod.connect).toHaveBeenCalledTimes(1);
    expect(httpSent).toHaveLength(2);
});

it("retries an unacknowledged WebSocket event over HTTP when the socket closes", async () => {
    const httpSent: Record<string, unknown>[] = [];
    const fakeWs = {
        send() {
            // Simulate socket closing right after send before server ACK arrives.
            queueMicrotask(() => rejectPendingTestEventsForSocket(fakeWs, new Error("closed")));
        },
    } as unknown as WebSocket;
    mockConnect.mockResolvedValue(fakeWs);
    mockSendHttpJson.mockImplementation(async (payload: Record<string, unknown>) => {
        httpSent.push(payload);
        return [JSON.stringify({ type: "CLIENT_TEST_EVENT_ACK", id: payload.id, ok: true })];
    });

    const sender = createTestEventSender("tok-retry");

    await sender.enqueue({ type: "test_run_update", status: "complete" });
    await sender.flush();

    expect(httpSent).toHaveLength(1);
    expect(httpSent[0]).toMatchObject({ type: "CLIENT_TEST_EVENT", token: "tok-retry" });
});

it("runClientTests fetches files, streams events live, and flushes before finishing", async () => {
    const sent: Record<string, unknown>[] = [];
    let activeDuringRun = false;

    const fakeSk = { builtin: { BaseException: class {} } } as unknown as SkulptRuntime;
    rstest.stubGlobal("Sk", fakeSk);
    mockConnect.mockResolvedValue({
        send(raw: string) {
            const parsed = JSON.parse(raw);
            sent.push(parsed);
            queueMicrotask(() => handleTestEventAck({ type: "CLIENT_TEST_EVENT_ACK", id: parsed.id, ok: true }));
        },
    } as unknown as WebSocket);
    mockAsyncToPromise.mockResolvedValue({
        run_id: "run-1",
        files: { "client_tests/test_ui.py": "def test_ok(): assert True\n" },
        options: {
            selection: { test_targets: ["client_tests/test_ui.py"], keyword_expression: "ok and not slow" },
            collect_only: true,
        },
    });
    mockRunTests.mockImplementation(
        async (
            sk: SkulptRuntime,
            opts: { targets?: string[]; keywordExpression?: string; collectOnly?: boolean; onEvent?: (e: TestEvent) => void }
        ) => {
            expect(sk).toBe(fakeSk);
            expect(opts.targets).toEqual(["client_tests/test_ui.py"]);
            expect(opts.keywordExpression).toBe("ok and not slow");
            expect(opts.collectOnly).toBe(true);
            activeDuringRun = isClientTestMode();
            const events: TestEvent[] = [
                { type: "test_run_update", status: "collecting_tests" },
                { type: "test_run_update", status: "complete", exit_code: "OK" },
            ];
            for (const evt of events) {
                opts.onEvent?.(evt);
            }
            return { exitCode: 0, events };
        }
    );

    await runClientTests("secret-token");

    expect(sent.map((m) => m.test_event)).toEqual([
        { type: "test_run_update", status: "collecting_tests" },
        { type: "test_run_update", status: "complete", exit_code: "OK" },
    ]);
    expect(activeDuringRun).toBe(true);
    expect(isClientTestMode()).toBe(false);
});

it("runClientTests emits an INTERNAL_ERROR completion event if fetching or running throws", async () => {
    const sent: Record<string, unknown>[] = [];
    rstest.stubGlobal("Sk", { builtin: { BaseException: class {} } });
    mockConnect.mockResolvedValue({
        send(raw: string) {
            const parsed = JSON.parse(raw);
            sent.push(parsed);
            queueMicrotask(() => handleTestEventAck({ type: "CLIENT_TEST_EVENT_ACK", id: parsed.id, ok: true }));
        },
    } as unknown as WebSocket);
    mockAsyncToPromise.mockRejectedValue(new Error("Permission denied"));

    await runClientTests("bad-token");

    expect(isClientTestMode()).toBe(false);
    expect(skulptPytestMod.runTests).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].test_event).toMatchObject({
        type: "test_run_update",
        status: "complete",
        exit_code: "INTERNAL_ERROR",
        error: { type: "Error", message: "Permission denied" },
    });
});

it("runClientTests immediately reports a bootError without fetching or running tests", async () => {
    const sent: Record<string, unknown>[] = [];
    rstest.stubGlobal("Sk", { builtin: { BaseException: class {} } });
    mockConnect.mockResolvedValue({
        send(raw: string) {
            const parsed = JSON.parse(raw);
            sent.push(parsed);
            queueMicrotask(() => handleTestEventAck({ type: "CLIENT_TEST_EVENT_ACK", id: parsed.id, ok: true }));
        },
    } as unknown as WebSocket);

    await runClientTests("boot-err-token", new Error("loadApp failed"));

    expect(isClientTestMode()).toBe(false);
    expect(mockAsyncToPromise).not.toHaveBeenCalled();
    expect(skulptPytestMod.runTests).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0].test_event).toMatchObject({
        type: "test_run_update",
        status: "complete",
        exit_code: "INTERNAL_ERROR",
        error: { type: "Error", message: "loadApp failed" },
    });
});


it("test-event sender rejects enqueue and flush when server rejects or HTTP delivery fails", async () => {
    mockConnect.mockResolvedValue({
        send(raw: string) {
            const parsed = JSON.parse(raw);
            queueMicrotask(() =>
                handleTestEventAck({ type: "CLIENT_TEST_EVENT_ACK", id: parsed.id, error: "Invalid token" })
            );
        },
    } as unknown as WebSocket);

    const rejectedSender = createTestEventSender("tok-reject");
    await expect(rejectedSender.enqueue({ type: "test_run_update", status: "complete" })).rejects.toThrow(
        /Invalid token/
    );
    await expect(rejectedSender.flush()).rejects.toThrow(/Invalid token/);
    expect(mockSendHttpJson).not.toHaveBeenCalled();

    mockConnect.mockRejectedValue(new Error("WS down"));
    mockSendHttpJson.mockRejectedValue(new Error("500"));
    const httpFailSender = createTestEventSender("tok-http-fail");
    await expect(httpFailSender.enqueue({ type: "test_run_update", status: "complete" })).rejects.toThrow(/500/);
    await expect(httpFailSender.flush()).rejects.toThrow(/500/);
});

it("runClientTests flushes logs and signals clientTestStdoutEnd to the parent IDE origin", async () => {
    const postMessage = rstest.fn();
    const fakeParent = { postMessage };
    rstest.stubGlobal("window", { parent: fakeParent });
    rstest.stubGlobal("Sk", { builtin: { BaseException: class {} } });
    mockData.serverParams = { clientTestIdeOrigin: "https://anvil.works" };

    mockConnect.mockResolvedValue({
        send(raw: string) {
            const parsed = JSON.parse(raw);
            queueMicrotask(() => handleTestEventAck({ type: "CLIENT_TEST_EVENT_ACK", id: parsed.id, ok: true }));
        },
    } as unknown as WebSocket);
    mockAsyncToPromise.mockResolvedValue({ files: { "test_a.py": "def test_ok(): pass\n" }, options: {} });
    mockRunTests.mockImplementation(async (_sk: unknown, opts: { onEvent?: (e: TestEvent) => void }) => {
        opts.onEvent?.({ type: "test_run_update", status: "complete", exit_code: "OK" });
    });

    await runClientTests("tok-end-signal");

    expect(mockFlushLog).toHaveBeenCalledTimes(1);
    expect(postMessage).toHaveBeenCalledWith({ fn: "clientTestStdoutEnd" }, "https://anvil.works");
});
