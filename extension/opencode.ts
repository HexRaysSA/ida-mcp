import { Plugin } from "@opencode/plugin";
import { createIdaMcp, IDA_TOOLS, type IdaToolContext } from "./core.ts";
import { IdaStatusRpc } from "./opencode-rpc.ts";

const notStarted =
  "Not started. IDA MCP starts on first use; run /ida check to verify now.";

function createSession() {
  const session = {
    status: notStarted,
    bridge: createIdaMcp<IdaToolContext>({
      agent: "opencode",
      showStatus(_ctx, state, details) {
        const label = {
          starting: "Starting",
          ready: "Connected",
          error: "Failed",
        }[state];
        session.status = [label, ...details].join("\n");
      },
    }),
  };
  session.bridge.startSession();
  return session;
}

export default Plugin.define({
  id: "ida-mcp",
  async setup(ctx) {
    const sessions = new Map<string, ReturnType<typeof createSession>>();
    const controller = new AbortController();
    function sessionFor(id: string) {
      controller.signal.throwIfAborted();
      let session = sessions.get(id);
      if (!session) {
        session = createSession();
        sessions.set(id, session);
      }
      return session;
    }

    await ctx.tool.transform((editor) => {
      for (const tool of IDA_TOOLS) {
        editor.add({
          name: tool.name,
          description: tool.description,
          input: tool.parameters,
          options: { codemode: false },
          async execute(args, call) {
            const result = await sessionFor(call.sessionID).bridge.call(
              tool,
              args as Record<string, unknown>,
              call.signal,
              (status) => {
                void call.progress({ status }).catch(() => undefined);
              },
              { cwd: ctx.location.directory, sessionID: call.sessionID },
            );
            return {
              content: result.content.map((item) =>
                item.type === "text"
                  ? item
                  : {
                      type: "file" as const,
                      uri: `data:${item.mimeType};base64,${item.data}`,
                      mime: item.mimeType,
                    },
              ),
            };
          },
        });
      }
    });

    await ctx.rpc.register(IdaStatusRpc, {
      async status(input) {
        const { sessionID, check } = input as {
          sessionID: string;
          check: boolean;
        };
        if (!check) return sessions.get(sessionID)?.status ?? notStarted;
        const info = await ctx.session.get({ sessionID });
        if (info.location.directory !== ctx.location.directory)
          throw new Error("Session belongs to a different directory");
        const session = sessionFor(sessionID);
        try {
          await session.bridge.check({
            cwd: info.location.directory,
            sessionID,
          });
        } catch (error) {
          if (!session.status.startsWith("Failed")) throw error;
        }
        return session.status;
      },
    });

    const watch = async () => {
      for await (const event of ctx.event.subscribe({
        types: ["session.deleted", "session.moved"],
        signal: controller.signal,
      })) {
        if (
          event.type === "session.moved" &&
          event.data.location.directory === ctx.location.directory
        )
          continue;
        const id = event.data.sessionID;
        const session = sessions.get(id);
        sessions.delete(id);
        await session?.bridge.endSession();
      }
    };
    void watch().catch((error) => {
      if (!controller.signal.aborted)
        console.error("IDA MCP session event stream failed:", error);
    });
    return async () => {
      controller.abort();
      await Promise.all(
        [...sessions.values()].map(({ bridge }) => bridge.endSession()),
      );
      sessions.clear();
    };
  },
});
