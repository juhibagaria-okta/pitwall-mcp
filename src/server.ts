import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config/okta.js";

const config = loadConfig();
serve({ fetch: createApp(config).fetch, port: config.port }, (info) => {
  console.log(`Pitwall MCP listening on :${info.port}`);
  console.log(`  resource : ${config.resourceUrl}`);
  console.log(`  issuer   : ${config.oktaIssuer}`);
  console.log(`  audience : ${config.oktaAudience}`);
  if (config.authBypassLocal) console.warn("  WARNING  : AUTH_BYPASS_LOCAL is ON (local smoke-testing only)");
});
