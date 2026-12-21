/**
 * 聚合服务 API 客户端 + SSE 订阅。
 */
(function () {
  const base = () => window.APP_CONFIG.apiBase;

  async function request(path, options = {}) {
    const { method = "GET", body, timeout = 8000 } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetch(`${base()}${path}`, {
        method,
        headers: body ? { "Content-Type": "application/json" } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      const text = await response.text();
      let payload = null;
      if (text) {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = { error: text };
        }
      }
      if (!response.ok) {
        throw new Error((payload && payload.error) || `请求失败（HTTP ${response.status}）`);
      }
      return payload;
    } finally {
      clearTimeout(timer);
    }
  }

  window.Api = {
    online: false,
    lastError: null,

    async health() {
      try {
        const payload = await request("/api/health", { timeout: 2500 });
        this.online = true;
        this.lastError = null;
        return payload;
      } catch (error) {
        this.online = false;
        this.lastError = error.message;
        return null;
      }
    },
    snapshot: () => request("/api/snapshot"),
    refreshIndex: () => request("/api/index/refresh", { method: "POST", timeout: 10000 }),
    deployment: () => request("/api/deployment"),
    reports: () => request("/api/reports"),
    report: (date) => request(`/api/reports/${encodeURIComponent(date)}`),
    generateReport: (date) =>
      request("/api/reports/generate", { method: "POST", body: { date: date || null }, timeout: 20000 }),
    notifications: () => request("/api/notifications"),
    markRead: (ids) => request("/api/notifications/read", { method: "POST", body: { ids: ids || [] } }),
    testNotification: () => request("/api/notifications/test", { method: "POST" }),
    settings: () => request("/api/settings"),
    saveSettings: (patch) => request("/api/settings", { method: "PUT", body: patch }),

    stream(handlers = {}) {
      if (typeof EventSource === "undefined") return () => {};
      let source;
      try {
        source = new EventSource(`${base()}/api/stream`);
      } catch {
        return () => {};
      }
      const bind = (name) => {
        source.addEventListener(name, (event) => {
          let payload = null;
          try {
            payload = JSON.parse(event.data);
          } catch {
            payload = null;
          }
          if (handlers[name]) handlers[name](payload);
        });
      };
      ["notification", "report", "settings", "hello"].forEach(bind);
      source.addEventListener("error", () => {
        if (handlers.error) handlers.error();
      });
      return () => source.close();
    },
  };
})();
