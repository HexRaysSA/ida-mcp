import { Plugin } from "@opencode/plugin/tui";
import { IdaStatusRpc } from "./opencode-rpc.ts";

export default Plugin.define({
  id: "ida-mcp.tui",
  setup(ctx) {
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "ida-mcp.status",
          title: "IDA MCP session status",
          palette: true,
          slash: { name: "ida", arguments: true },
          async run(input) {
            const route = ctx.ui.router.current();
            const action = input?.trim() || "status";
            let message: string;
            if (route.type !== "session")
              message = "Open a session to check IDA MCP.";
            else if (action !== "check" && action !== "status")
              message = "Use /ida status or /ida check.";
            else {
              try {
                const status = await ctx.client
                  .rpc(IdaStatusRpc)
                  .status(
                    { sessionID: route.sessionID, check: action === "check" },
                    {
                      location:
                        ctx.data.session.get(route.sessionID)?.location ??
                        ctx.location,
                    },
                  );
                message = String(status);
              } catch (error) {
                message = `Unable to check IDA MCP: ${error instanceof Error ? error.message : error}`;
              }
            }
            await ctx.ui.dialog.alert({ title: "IDA MCP", message });
          },
        },
      ],
    }));
  },
});
