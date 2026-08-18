// Vercel Function serving the WebSocket signaling relay at /api/ws
// (exposed to clients as plain "/ws" via the rewrite in vercel.ts).
// See https://vercel.com/docs/functions/websockets — Vercel Functions
// speak `ws` natively with no extra config, this is the officially
// documented pattern (a plain Node http.Server exported as default).
const http = require("http");
const { WebSocketServer } = require("ws");
const { attachSignaling } = require("../lib/signaling");

const server = http.createServer();
const wss = new WebSocketServer({ server });
attachSignaling(wss);

module.exports = server;
