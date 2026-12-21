/**
 * SSE 推送中心：服务端单向推送（Server-Sent Events）。
 * 相比 WebSocket 更简单，浏览器端用 EventSource 自动重连，适合“日报生成”“通知”这类推送。
 */
class Hub {
  constructor() {
    this.clients = new Set();
    this.heartbeat = setInterval(() => this.ping(), 25000);
    if (this.heartbeat.unref) this.heartbeat.unref();
  }

  get size() {
    return this.clients.size;
  }

  add(req, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.write(": connected\n\n");
    this.clients.add(res);

    const drop = () => {
      this.clients.delete(res);
    };
    req.on("close", drop);
    req.on("error", drop);
    res.on("error", drop);

    this.sendTo(res, "hello", { at: new Date().toISOString(), clients: this.clients.size });
  }

  sendTo(res, event, payload) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      this.clients.delete(res);
    }
  }

  broadcast(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of this.clients) {
      try {
        client.write(frame);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  ping() {
    for (const client of this.clients) {
      try {
        client.write(`: ping ${Date.now()}\n\n`);
      } catch {
        this.clients.delete(client);
      }
    }
  }

  closeAll() {
    clearInterval(this.heartbeat);
    for (const client of this.clients) {
      try {
        client.end();
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }
}

module.exports = { Hub };
