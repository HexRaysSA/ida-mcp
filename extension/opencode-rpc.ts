import { Rpc } from "@opencode/plugin/rpc";

export const IdaStatusRpc = Rpc.define({
  id: "ida-mcp",
  methods: {
    status: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          check: { type: "boolean" },
        },
        required: ["sessionID", "check"],
        additionalProperties: false,
      },
      output: { type: "string" },
    },
  },
  events: {},
});
