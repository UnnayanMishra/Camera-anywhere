// WebSocket signaling relay, shared between local dev (server.js) and the
// deployed Vercel Function (api/ws.js) so the two never drift.
//
// Uses Redis (via ioredis, over the TCP/TLS `REDIS_URL` Upstash provides —
// their REST API can't do SUBSCRIBE) as the coordination layer instead of
// an in-memory Map. This is required on Vercel: two different WebSocket
// connections are not guaranteed to land on the same Function instance
// (https://vercel.com/docs/functions/websockets#manage-persistent-state),
// so the receiver and sender's connections may live in separate processes
// with no shared memory. Redis presence keys + pub/sub bridge that gap.
// Locally (server.js, one process) this still works identically — it's
// just a slightly indirect way to do what an in-memory Map did before,
// and keeps the two environments running the exact same code path.
//
// Falls back to the old in-memory Map when REDIS_URL isn't set (keeps
// local dev usable without requiring a Redis instance for quick testing).
//
// Room model: one receiver (the desktop app) + one sender (the remote
// browser). Messages: {type:"create"|"join"|"signal"|"leave", room, data?}
// Relay: {type:"signal", data} forwarded to the other peer in the room.
// Events: {type:"created"|"joined"|"peer-joined"|"peer-left"|"error", ...}

const PRESENCE_TTL_SECONDS = 3600; // safety-net expiry, refreshed isn't needed for a single call session

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function attachSignaling(wss) {
  if (process.env.REDIS_URL) {
    attachRedisSignaling(wss);
  } else {
    console.warn("[signaling] REDIS_URL not set — using in-memory rooms (fine for single-process local dev only)");
    attachMemorySignaling(wss);
  }
}

// ---- Redis-backed implementation (production / anywhere multi-instance) ----
function attachRedisSignaling(wss) {
  const Redis = require("ioredis");

  wss.on("connection", (ws) => {
    ws.meta = { room: null, role: null };
    let subscriber = null;
    // One regular-command connection per WS connection is simplest and
    // correct; expected concurrency here is tiny (a handful of sessions),
    // so the extra TCP connections are a non-issue.
    const redis = new Redis(process.env.REDIS_URL);

    async function subscribeToRoom(room) {
      subscriber = new Redis(process.env.REDIS_URL);
      await subscriber.subscribe(`room:${room}`);
      subscriber.on("message", (_channel, raw) => {
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          return;
        }
        // Redis delivers PUBLISH to every subscriber of the channel,
        // including this same connection if it published the message —
        // ignore our own echoed messages.
        if (msg.from === ws.meta.role) return;
        send(ws, msg.payload);
      });
    }

    ws.on("message", async (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (msg.type === "create" && typeof msg.room === "string") {
        ws.meta = { room: msg.room, role: "receiver" };
        await redis.set(`room:${msg.room}:receiver`, "1", "EX", PRESENCE_TTL_SECONDS);
        await subscribeToRoom(msg.room);
        send(ws, { type: "created", room: msg.room });
        const senderPresent = await redis.get(`room:${msg.room}:sender`);
        if (senderPresent) {
          send(ws, { type: "peer-joined" });
          // Also tell the SENDER that a (possibly new) receiver is here, so it
          // renegotiates and sends a fresh offer. Without this, a receiver that
          // reconnects — which happens routinely, since Vercel closes idle
          // WebSockets — waits forever for an offer that was already consumed
          // by its previous connection, and the video never appears.
          await redis.publish(
            `room:${msg.room}`,
            JSON.stringify({ from: "receiver", payload: { type: "peer-joined" } })
          );
        }
      } else if (msg.type === "join" && typeof msg.room === "string") {
        const receiverPresent = await redis.get(`room:${msg.room}:receiver`);
        if (!receiverPresent) {
          return send(ws, { type: "error", error: "room-not-found" });
        }
        ws.meta = { room: msg.room, role: "sender" };
        await redis.set(`room:${msg.room}:sender`, "1", "EX", PRESENCE_TTL_SECONDS);
        await subscribeToRoom(msg.room);
        send(ws, { type: "joined", room: msg.room });
        await redis.publish(`room:${msg.room}`, JSON.stringify({ from: "sender", payload: { type: "peer-joined" } }));
      } else if (msg.type === "signal" && ws.meta.room) {
        await redis.publish(
          `room:${ws.meta.room}`,
          JSON.stringify({ from: ws.meta.role, payload: { type: "signal", data: msg.data } })
        );
      }
    });

    ws.on("close", async () => {
      const { room, role } = ws.meta;
      if (subscriber) {
        subscriber.disconnect();
      }
      if (room && role) {
        await redis.del(`room:${room}:${role}`).catch(() => {});
        await redis
          .publish(`room:${room}`, JSON.stringify({ from: role, payload: { type: "peer-left" } }))
          .catch(() => {});
      }
      redis.disconnect();
    });
  });
}

// ---- In-memory fallback (local dev only, no Redis needed) ----
function attachMemorySignaling(wss) {
  const rooms = new Map();

  wss.on("connection", (ws) => {
    ws.meta = { room: null, role: null };

    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }

      if (msg.type === "create" && typeof msg.room === "string") {
        const room = rooms.get(msg.room) || { receiver: null, sender: null };
        room.receiver = ws;
        rooms.set(msg.room, room);
        ws.meta = { room: msg.room, role: "receiver" };
        send(ws, { type: "created", room: msg.room });
        if (room.sender) {
          send(ws, { type: "peer-joined" });
          // Mirror of the Redis path: nudge the sender to renegotiate so a
          // reconnecting receiver gets a fresh offer.
          send(room.sender, { type: "peer-joined" });
        }
      } else if (msg.type === "join" && typeof msg.room === "string") {
        const room = rooms.get(msg.room);
        if (!room || !room.receiver) {
          return send(ws, { type: "error", error: "room-not-found" });
        }
        if (room.sender && room.sender.readyState === room.sender.OPEN) {
          return send(ws, { type: "error", error: "room-busy" });
        }
        room.sender = ws;
        ws.meta = { room: msg.room, role: "sender" };
        send(ws, { type: "joined", room: msg.room });
        send(room.receiver, { type: "peer-joined" });
      } else if (msg.type === "signal" && ws.meta.room) {
        const room = rooms.get(ws.meta.room);
        if (!room) return;
        const other = ws.meta.role === "receiver" ? room.sender : room.receiver;
        send(other, { type: "signal", data: msg.data });
      }
    });

    ws.on("close", () => {
      const { room: roomId, role } = ws.meta;
      if (!roomId) return;
      const room = rooms.get(roomId);
      if (!room) return;
      if (role === "sender" && room.sender === ws) {
        room.sender = null;
        send(room.receiver, { type: "peer-left" });
      } else if (role === "receiver" && room.receiver === ws) {
        room.receiver = null;
        send(room.sender, { type: "peer-left" });
        if (!room.sender) rooms.delete(roomId);
      }
    });
  });
}

module.exports = { attachSignaling };
