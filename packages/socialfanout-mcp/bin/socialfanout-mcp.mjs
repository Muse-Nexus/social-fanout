#!/usr/bin/env node
// Entry point for `npx socialfanout-mcp`.
// The compiled stdio MCP server lives in ../dist (built from the canonical
// src/mcp sources). We import its exported runner and start it; the server
// reads FANOUT_API_KEY and FANOUT_API_BASE_URL from the environment.
import { runStdioServer } from "../dist/server.js";

// Hosted customers only need their key. Keep either explicit base override,
// including the legacy name; the canonical source runner still defaults local.
// Blank values count as unset, so an empty override never falls through to
// the source runner's localhost default.
process.env.FANOUT_API_BASE_URL =
  process.env.FANOUT_API_BASE_URL?.trim() ||
  process.env.POSTFIZZ_API_BASE_URL?.trim() ||
  "https://socialfanout.com";

void runStdioServer();
