// Anywhere Camera web project — static sender page (index.html) + the
// /api/ws WebSocket signaling Function. No framework: this is a plain
// static site with one serverless function, so `framework` stays null.
//
// The rewrite keeps clients (both the sender page's own script and the
// desktop app) pointed at the same plain "/ws" path in every environment
// — locally server.js's WebSocketServer already answers there directly,
// and here the request gets routed to the api/ws.js Function instead.
import { routes, type VercelConfig } from "@vercel/config/v1";

export const config: VercelConfig = {
  framework: null,
  rewrites: [routes.rewrite("/ws", "/api/ws")],
};
