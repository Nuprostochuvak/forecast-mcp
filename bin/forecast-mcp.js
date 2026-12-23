#!/usr/bin/env node
// MCP server (stdio). Add to an MCP client as:
//   { "command": "node", "args": ["/path/to/forecast-mcp/bin/forecast-mcp.js"] }
import { serve } from '../src/mcp.js';
serve();
