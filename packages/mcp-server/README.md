# what-mcp

> ## ⚠️ DEPRECATED
>
> **This package is deprecated and no longer maintained. Use [`what-devtools-mcp`](https://www.npmjs.com/package/what-devtools-mcp) instead** for current documentation and live runtime debugging (signals, components, dependency graphs, screenshots).
>
> Migration:
>
> ```diff
> {
>   "mcpServers": {
>     "what-framework": {
>       "command": "npx",
> -     "args": ["what-mcp"]
> +     "args": ["what-devtools-mcp"]
>     }
>   }
> }
> ```
>
Setting the command switches servers. For workflows that call the old documentation
tools, use MCP `resources/list` to discover the current resources and
`resources/read` to open one.

| Tool in `what-mcp` | Replacement in `what-devtools-mcp` |
|---|---|
| `what_overview` | Read `what://docs/agent-guide` |
| `what_search` | List resources and select by topic, then search the returned text in your client |
| `what_hooks` | Read the hooks section of `what://docs/api-reference` |
| Other documentation topic tools | Use the `what://docs/*` resource named in the old tool's response |


[Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server for [What Framework](https://whatfw.com). Gives AI assistants access to What Framework documentation, API references, and code examples.

## Install

```bash
npm install what-mcp
```

## Usage

### With Claude Desktop

Add to your Claude Desktop config (`~/Library/Application Support/Claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "what-framework": {
      "command": "npx",
      "args": ["what-mcp"]
    }
  }
}
```

### Run directly

```bash
npx what-mcp
```

The server communicates over stdio using the MCP protocol.

## Available Tools

The topic documentation described the 0.12 API and has been removed: every topic tool, and `what_search`, now answers with the `what-devtools-mcp` resource (`what://docs/*`) that covers the topic. `what_overview` still answers directly.

| Tool | Description |
|---|---|
| `what_overview` | Framework overview and key features |
| `what_signals` | Signals and reactive primitives (`signal`, `computed`, `effect`, `batch`) |
| `what_components` | Components, `h()` function, and mounting |
| `what_hooks` | React-compatible hooks (`useState`, `useEffect`, `useMemo`, etc.) |
| `what_islands` | Islands architecture and partial hydration |
| `what_routing` | File-based and programmatic routing |
| `what_forms` | Form utilities and validation rules |
| `what_data_fetching` | Data fetching with `useSWR` and `useQuery` |
| `what_animation` | Animation primitives (springs, tweens, gestures) |
| `what_accessibility` | Accessibility utilities (focus traps, ARIA helpers, screen reader) |
| `what_skeleton` | Skeleton loaders and loading states |
| `what_ssr` | Server-side rendering and static generation |
| `what_cli` | CLI commands and configuration |
| `what_search` | Search across all documentation topics |

## Example

When connected, an AI assistant can use these tools to answer questions about What Framework:

- "How do I create a signal?" -> calls `what_signals`
- "Show me how routing works" -> calls `what_routing`
- "How do I set up SSR?" -> calls `what_ssr`
- "Search for useForm" -> calls `what_search` with query "useForm"

## Links

- [Documentation](https://whatfw.com)
- [GitHub](https://github.com/CelsianJs/what-framework)
- [MCP Specification](https://modelcontextprotocol.io/)

## License

MIT. The frozen npm release, 0.12.4, omits the license file.
Include the [repository license](../../LICENSE) if you redistribute that tarball.
