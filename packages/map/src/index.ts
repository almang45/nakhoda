export { dbPath, openMap } from "./db.js";
export { repoRoot } from "./git.js";
export { ensureFresh, updateMap, type UpdateOptions, type UpdateReport } from "./indexer.js";
export { CAPS, capped, findSymbol, outline, stats, tree, whoUses, type Stats } from "./query.js";
export { callTool, handleMessage, serveStdio } from "./mcp.js";
export { hotSpots, projectMap } from "./projectMap.js";
