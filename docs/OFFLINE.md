# Installing IDA MCP without network access

`ida-mcp-offline-<version>.tar.gz`, attached to each
[release](https://github.com/HexRaysSA/ida-mcp/releases), contains the IDA plugin,
the MCP server and their Python dependencies for Windows, macOS and Linux.

## Requirements

On the offline machine:

- IDA 9.4 or higher, with a valid license, EULA accepted
- Python 3.11 to 3.14, selected as IDA's Python
- [hcli](https://hcli.docs.hex-rays.com/)
- An agent that supports MCP, and a model that it can reach

uv, Git and a Python package index are not needed.

## Install

1. Copy the archive to the offline machine and unpack it:

   ```bash
   tar -xzf ida-mcp-offline-<version>.tar.gz
   ```

2. Close IDA and install the plugin and the server into IDA's Python environment:

   ```bash
   hcli plugin --repo ./ida-mcp-offline-<version> install ida-mcp
   ```

3. Print the path of the server:

   ```bash
   hcli ida python find-script ida-mcp
   ```

4. Add the server to your agent, with the path from step 3.

   Agents may not pass your environment variables to the server. If
   `IDAPYTHON_VENV_EXECUTABLE` or `IDAUSR` is set on your machine, add it with its
   current value, as shown for `IDAPYTHON_VENV_EXECUTABLE` below. Otherwise, leave
   that part out.

   Claude Code:

   ```bash
   claude mcp add --scope user ida --env IDAPYTHON_VENV_EXECUTABLE=/path/to/venv/bin/python -- /path/to/ida-mcp stdio --agent=claude
   ```

   Other agents, in their MCP JSON configuration:

   ```json
   {
     "mcpServers": {
       "ida": {
         "command": "/path/to/ida-mcp",
         "args": ["stdio", "--agent=my-agent"],
         "env": {
           "IDAPYTHON_VENV_EXECUTABLE": "/path/to/venv/bin/python"
         }
       }
     }
   }
   ```

   In JSON, write each backslash of a Windows path twice.

5. Restart the agent and ask it to open a file in IDA.

If the ida-mcp agent plugin is installed from an online setup, disable it.
Otherwise the agent runs a second server, whose version can differ from the
version of the plugin in IDA. In Claude Code:

```bash
claude plugin disable ida-mcp@HexRaysSA
```

## Update

Unpack the new archive, close IDA and the agent, and run:

```bash
hcli plugin --repo ./ida-mcp-offline-<version> upgrade ida-mcp
```

The path of the server stays the same.

## Limitations

`ida-mcp dashboard` does not show the Claude Code or Codex transcript next to the
tool calls, because the hook that links them is part of the online agent plugin.
