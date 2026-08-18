// Local dev server only. Production deployment (Vercel) serves index.html
// as a static file automatically and runs api/ws.js as a Function — see
// vercel.ts for the /ws -> /api/ws rewrite that keeps both environments
// answering on the same "/ws" path. This file exists purely so
// `npm start` gives a single localhost URL that behaves like production
// during development.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");
const { attachSignaling } = require("./lib/signaling");

const PORT = process.env.PORT || 8787;
const ROOT_DIR = __dirname;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  let filePath = url.pathname === "/" ? "/index.html" : url.pathname;
  filePath = path.normalize(filePath).replace(/^(\.\.[\/\\])+/, "");
  const full = path.join(ROOT_DIR, filePath);
  if (!full.startsWith(ROOT_DIR) || full.startsWith(path.join(ROOT_DIR, "api"))) {
    res.writeHead(403);
    return res.end("Forbidden");
  }
  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: "/ws" });
attachSignaling(wss);

server.listen(PORT, () => {
  console.log(`Anywhere Camera server on http://localhost:${PORT} (ws: /ws)`);
});
