// Pins for the Claude Desktop extension served at /downloads/socialfanout.mcpb.
// scripts/build-mcpb.mjs builds it from the committed socialfanout-mcp 0.1.7
// archive; `node scripts/build-mcpb.mjs --check` reproduces these bytes. After
// an intended rebuild, update this pin and the SHA-256 shown on /quickstart,
// /agents and /docs/quickstart.md together.
export const MCPB_DOWNLOAD_PATH = "/downloads/socialfanout.mcpb";
export const MCPB_SHA256 = "5f07a0a6d31c6ab458808d5481686e4e866e95a62f8d6a42541c6b19d3d1ce94";
export const MCPB_SERVER_VERSION = "0.1.7";
