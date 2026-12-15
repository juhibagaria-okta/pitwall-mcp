import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config/okta.js";

export const config = { runtime: "nodejs" };
const app = createApp(loadConfig());
const handler = (req: Request) => app.fetch(req);

// Vercel Node runtime Web-standard handlers
export const GET = handler;
export const POST = handler;
export const DELETE = handler;
export const OPTIONS = handler;
