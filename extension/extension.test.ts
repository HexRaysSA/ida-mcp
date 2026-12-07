import assert from "node:assert/strict";
import { readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";

import { IDA_TOOLS, MAX_OUTPUT_BYTES, truncateOutput } from "./core.ts";
import openCodePlugin from "./opencode.ts";
import { settings as ompSettings } from "./test-stubs/omp.ts";

// Neither host's packages are installed: each entry point is loaded against a
// stub of the host modules it imports.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const host = specifier.startsWith("@earendil-works/")
      ? "pi"
      : specifier.startsWith("@oh-my-pi/")
        ? "omp"
        : undefined;
    if (!host) return nextResolve(specifier, context);
    return {
      url: new URL(`./test-stubs/${host}.ts`, import.meta.url).href,
      shortCircuit: true,
    };
  },
});
type Factory = (pi: never) => void;
const factories: Record<"pi" | "omp", Factory> = {
  pi: (await import("./pi.ts")).default,
  omp: (await import("./omp.ts")).default,
};

type Handler = (...args: unknown[]) => unknown;
type Tool = {
  name: string;
  loadMode?: string;
  renderCall: (...args: unknown[]) => { render(width: number): string[] };
  execute: (...args: unknown[]) => Promise<unknown>;
};

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function createHost(kind: "pi" | "omp" = "pi", discoverable = false) {
  const handlers = new Map<string, Handler>();
  const tools = new Map<string, Tool>();
  const status: { type: string; error?: string }[] = [];
  let widgetCalls = 0;
  const pi = {
    pi: { settings: {} },
    events: {
      emit(_channel: string, data: (typeof status)[number]) {
        status.push(data);
      },
    },
    registerFlag() {},
    getFlag() {
      return discoverable;
    },
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
    },
    registerTool(tool: Tool) {
      tools.set(tool.name, tool);
    },
  };
  const ctx = {
    cwd: resolve("agent-workspace"),
    ui: {
      setWidget() {
        widgetCalls++;
      },
    },
    sessionManager: { getSessionFile: () => undefined },
  };
  factories[kind](pi as never);
  return {
    tools,
    status,
    ctx,
    get widgetCalls() {
      return widgetCalls;
    },
    start() {
      return handlers.get("session_start")!({}, ctx);
    },
    async shutdown() {
      await handlers.get("session_shutdown")!({}, ctx);
    },
    execute(
      name: string,
      args: Record<string, unknown> = {},
      signal?: AbortSignal,
    ) {
      const tool = tools.get(`ida_${name}`);
      assert.ok(tool, `${name} must be available before MCP starts`);
      return tool.execute("call", args, signal, undefined, ctx);
    },
  };
}

function mockMcp(t: TestContext) {
  return {
    connect: t.mock.method(Client.prototype, "connect", async () => undefined),
    listTools: t.mock.method(Client.prototype, "listTools", async () => ({
      tools: [],
    })),
    callTool: t.mock.method(Client.prototype, "callTool", async () => ({
      content: [{ type: "text", text: "ready" }],
    })),
    close: t.mock.method(Client.prototype, "close", async () => undefined),
  };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("OpenCode registers offline, shares in-flight startup per chat, and isolates clients", async (t) => {
  const mcp = mockMcp(t);
  mcp.listTools.mock.mockImplementation(async () => ({
    tools: IDA_TOOLS.map((tool) => ({
      name: tool.mcpName,
      inputSchema: tool.parameters,
    })),
  }));
  const cwd = resolve("workspace with spaces");
  type RegisteredTool = {
    name: string;
    execute(args: object, context: object): Promise<unknown>;
  };
  const tools = new Map<string, RegisteredTool>();
  let status!: (input: {
    sessionID: string;
    check: boolean;
  }) => Promise<string>;
  const stop = await openCodePlugin.setup({
    location: { directory: cwd },
    session: { get: async () => ({ location: { directory: cwd } }) },
    rpc: {
      register(_: unknown, methods: { status: typeof status }) {
        status = methods.status;
      },
    },
    tool: {
      transform(fn: (editor: { add(tool: RegisteredTool): void }) => void) {
        fn({
          add(tool) {
            tools.set(tool.name, tool);
          },
        });
      },
    },
    event: { async *subscribe() {} },
  } as never);
  t.after(async () => {
    if (stop) await stop();
  });
  assert.deepEqual(
    [...tools.keys()],
    IDA_TOOLS.map((tool) => tool.name),
  );
  assert.match(
    await status({ sessionID: "ses_one", check: false }),
    /Not started/,
  );
  assert.equal(mcp.connect.mock.callCount(), 0);
  const open = (sessionID: string) =>
    tools
      .get("ida_open_database")!
      .execute(
        { path: "same.bin" },
        { sessionID, signal: new AbortController().signal },
      );
  await Promise.all([
    open("ses_one"),
    status({ sessionID: "ses_one", check: true }),
  ]);
  assert.equal(mcp.connect.mock.callCount(), 1);
  assert.equal(mcp.listTools.mock.callCount(), 1);
  assert.match(
    await status({ sessionID: "ses_two", check: false }),
    /Not started/,
  );
  await open("ses_two");
  const [a, b] = mcp.callTool.mock.calls;
  assert.notEqual(a.this, b.this);
  for (const [call, id] of [
    [a, "ses_one"],
    [b, "ses_two"],
  ] as const) {
    assert.deepEqual(call.arguments[0], {
      name: "open_database",
      arguments: { path: resolve(cwd, "same.bin") },
      _meta: { "ai.opencode/sessionID": id },
    });
  }
});

for (const [kind, discoverable] of [
  ["pi", false],
  ["omp", false],
  ["omp", true],
] as const) {
  test(`${kind}${discoverable ? " discoverable" : ""}: lazy startup is shared and cancellation does not dispatch`, async (t) => {
    const mcp = mockMcp(t);
    const discoveryStarted = deferred();
    const discovery = deferred();
    mcp.listTools.mock.mockImplementation(async () => {
      discoveryStarted.resolve();
      await discovery.promise;
      return { tools: [] };
    });
    const host = createHost(kind, discoverable);
    t.after(() => host.shutdown());
    assert.equal(host.start(), undefined);
    await new Promise<void>((done) => setImmediate(done));
    assert.equal(mcp.connect.mock.callCount(), 0);
    assert.equal(host.widgetCalls, 0);
    assert.equal(host.status.length, 0);
    if (kind === "omp") {
      assert.equal(
        host.tools.get("ida_reference")?.loadMode,
        discoverable ? "discoverable" : "essential",
      );
    }

    const cancelled = new AbortController();
    cancelled.abort();
    await assert.rejects(
      host.execute("reference", { query: "decompile" }, cancelled.signal),
      { name: "AbortError" },
    );
    assert.equal(mcp.connect.mock.callCount(), 0);

    const waiting = new AbortController();
    const cancelledCall = host.execute(
      "reference",
      { query: "decompile" },
      waiting.signal,
    );
    const successfulCall = host.execute("list_databases");
    await discoveryStarted.promise;
    assert.equal(mcp.connect.mock.callCount(), 1);
    assert.equal(mcp.callTool.mock.callCount(), 0);
    waiting.abort();
    discovery.resolve();
    await assert.rejects(cancelledCall, { name: "AbortError" });
    await successfulCall;
    assert.equal(mcp.listTools.mock.callCount(), 1);
    assert.equal(
      mcp.callTool.mock.callCount(),
      1,
      "cancelled calls must never reach IDA",
    );
    await host.execute("list_databases");
    assert.equal(
      mcp.connect.mock.callCount(),
      1,
      "later calls must reuse the connection",
    );
    if (kind === "omp") {
      assert.equal(host.widgetCalls, 0);
      assert.deepEqual(
        host.status.map((event) => event.type),
        ["connecting", "connected"],
      );
    }
  });
}

test("startup failure reaches all callers; a later explicit call can start again", async (t) => {
  const mcp = mockMcp(t);
  const failure = new Error("backend launch failed");
  mcp.connect.mock.mockImplementationOnce(async () => {
    throw failure;
  });
  const host = createHost("omp");
  t.after(async () => {
    await host.shutdown();
    for (const event of host.status) {
      const logPath = event.error?.split(" — Log: ")[1];
      if (logPath) await rm(dirname(logPath), { recursive: true, force: true });
    }
  });
  host.start();
  await Promise.all([
    assert.rejects(
      host.execute("reference", { query: "decompile" }),
      (error) => error === failure,
    ),
    assert.rejects(
      host.execute("list_databases"),
      (error) => error === failure,
    ),
  ]);
  assert.equal(mcp.connect.mock.callCount(), 1);
  assert.equal(mcp.callTool.mock.callCount(), 0);
  assert.equal(mcp.close.mock.callCount(), 1);
  assert.deepEqual(
    host.status.map((event) => event.type),
    ["connecting", "failed"],
  );
  await host.execute("list_databases");
  assert.equal(mcp.connect.mock.callCount(), 2);
  assert.equal(mcp.callTool.mock.callCount(), 1);
});

test("shutdown during discovery cannot attach the old connection to a new session", async (t) => {
  const mcp = mockMcp(t);
  const discoveryStarted = deferred();
  const discovery = deferred();
  mcp.listTools.mock.mockImplementationOnce(async () => {
    discoveryStarted.resolve();
    await discovery.promise;
    return { tools: [] };
  });
  const host = createHost("omp");
  t.after(() => host.shutdown());
  host.start();
  const oldCall = host.execute("list_databases");
  await discoveryStarted.promise;
  await host.shutdown();
  host.start();
  await host.execute("list_databases");
  discovery.resolve();
  await assert.rejects(oldCall, /session ended/);
  assert.equal(mcp.callTool.mock.callCount(), 1);
  await host.execute("list_databases");
  assert.equal(mcp.connect.mock.callCount(), 2);
  assert.deepEqual(
    host.status.map((event) => event.type),
    ["connecting", "connecting", "connected"],
  );
});

test("shutdown before the SDK loads cannot launch a backend for the next session", async (t) => {
  const mcp = mockMcp(t);
  const host = createHost("omp");
  t.after(() => host.shutdown());
  host.start();
  const oldCall = host.execute("list_databases");
  await host.shutdown();
  host.start();
  await assert.rejects(oldCall, /session ended/);
  assert.equal(mcp.connect.mock.callCount(), 0);
  await host.execute("list_databases");
  assert.equal(mcp.connect.mock.callCount(), 1);
});

test("open_database resolves paths from the agent workspace", async (t) => {
  const mcp = mockMcp(t);
  const host = createHost();
  t.after(() => host.shutdown());
  host.start();
  const relativeArgs = { path: "tests/crackme03.elf" };
  const absolutePath = resolve(host.ctx.cwd, "binary.elf");
  await host.execute("open_database", relativeArgs);
  await host.execute("open_database", { path: absolutePath });
  await host.execute("open_database", { path: "~/binary.elf" });
  assert.deepEqual(
    mcp.callTool.mock.calls.map((call) => call.arguments[0]!.arguments),
    [
      { path: resolve(host.ctx.cwd, "tests/crackme03.elf") },
      { path: absolutePath },
      { path: "~/binary.elf" },
    ],
  );
  assert.deepEqual(relativeArgs, { path: "tests/crackme03.elf" });
});

test("execute_python previews expand in each host's renderer signature", async () => {
  const args = {
    code: Array.from({ length: 12 }, (_, i) => `line${i}`).join("\n"),
  };
  for (const kind of ["pi", "omp"] as const) {
    const host = createHost(kind);
    host.start();
    const render = (expanded: boolean) => {
      const tool = host.tools.get("ida_execute_python")!;
      // Pi: (args, theme, context). OMP: (args, options, theme).
      const view =
        kind === "pi"
          ? tool.renderCall(args, theme, { expanded })
          : tool.renderCall(args, { expanded }, theme);
      return view.render(80);
    };
    const collapsed = render(false);
    assert.ok(collapsed.includes("line9") && !collapsed.includes("line10"));
    assert.match(collapsed.at(-1)!, /2 more lines.*app\.tools\.expand/);
    assert.ok(render(true).includes("line11"), kind);
    await host.shutdown();
  }
});

test("omp wraps rows to the view width", async () => {
  // The helpers load asynchronously after the factory returns.
  const host = createHost("omp");
  await new Promise<void>((done) => setImmediate(done));
  host.start();
  const rows = host.tools
    .get("ida_reference")!
    .renderCall({ query: "x".repeat(30) }, { expanded: false }, theme)
    .render(20);
  assert.ok(rows.every((row) => row.length <= 20));
  assert.ok(rows.includes(""), "blank separator rows survive wrapping");
  await host.shutdown();
});

test("omp turns off the built-in disassembler unless the user chose one", async () => {
  const settle = () => new Promise<void>((done) => setImmediate(done));
  ompSettings.overrides.length = 0;
  createHost("omp");
  await settle();
  assert.deepEqual(ompSettings.overrides, [["disassembler.backend", "none"]]);

  ompSettings.overrides.length = 0;
  ompSettings.configured = true;
  createHost("omp");
  await settle();
  ompSettings.configured = false;
  assert.deepEqual(ompSettings.overrides, []);
});

test("long output is cut at a line boundary and saved in full", async (t) => {
  assert.deepEqual(truncateOutput("a\nb"), {
    content: "a\nb",
    truncated: false,
  });
  assert.deepEqual(truncateOutput("a\nb\nc", 2), {
    content: "a\nb",
    truncated: true,
  });
  assert.deepEqual(truncateOutput("aaaa\nbbbb", 10, 6), {
    content: "aaaa",
    truncated: true,
  });
  // An oversized first line is cut without splitting a character.
  assert.deepEqual(truncateOutput("ééé", 10, 3), {
    content: "é",
    truncated: true,
  });

  const mcp = mockMcp(t);
  const full = `${"x".repeat(MAX_OUTPUT_BYTES)}\ntail`;
  mcp.callTool.mock.mockImplementation(async () => ({
    content: [{ type: "text", text: full }],
  }));
  const host = createHost();
  t.after(() => host.shutdown());
  host.start();
  const result = (await host.execute("list_databases")) as {
    content: { text: string }[];
    details: { fullOutputPath: string };
  };
  t.after(() =>
    rm(dirname(result.details.fullOutputPath), { recursive: true }),
  );
  assert.match(result.content[0].text, /^x+\n\n\[Output truncated to /);
  assert.equal(await readFile(result.details.fullOutputPath, "utf8"), full);
});
