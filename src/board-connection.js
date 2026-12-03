const YarrboardClient = require("yarrboard-client");

const INITIAL_RETRY_MS = 5000;
const MAX_RETRY_MS = 60000;
const CONNECT_TIMEOUT_MS = 10000;

class BoardConnection extends YarrboardClient {
  constructor(app, ...options) {
    super(...options);
    this.app = app;
    this.retryDelay = INITIAL_RETRY_MS;
    this.offline = false;
  }

  start() {
    if (this.ws || this.retryTimer)
      return;
    this.stopped = false;
    this.connect();
  }

  connect() {
    try {
      super._createWebsocket();
    } catch (error) {
      this.scheduleRetry(error.code ?? "invalid WebSocket connection");
      return;
    }

    const socket = this.ws;
    this.connectTimer = setTimeout(() => {
      this.failure = "connection timed out";
      socket.terminate();
    }, CONNECT_TIMEOUT_MS);
  }

  // The upstream transport logs every attempt and can log command payloads.
  log() {}

  _onopen(event) {
    clearTimeout(this.connectTimer);
    this.failure = undefined;
    super._onopen(event);
    this._sendQueue();
  }

  _sendQueue() {
    if (!this.stopped && this.isOpen())
      super._sendQueue();
  }

  _onerror(event) {
    this.failure ??= event.error?.code || event.code;
  }

  _onclose(event) {
    clearTimeout(this.connectTimer);
    this.stopPolling();
    this.closed = true;
    this.ws = null;
    this.config = false;
    this.controlUpdate = null;
    if (!this.stopped)
      this.scheduleRetry(this.failure ?? `WebSocket close ${event.code}`);
  }

  scheduleRetry(reason) {
    if (this.retryTimer || this.stopped)
      return;
    this.state = "RETRYING";
    const delay = this.retryDelay;
    this.retryDelay = Math.min(delay * 2, MAX_RETRY_MS);
    if (!this.offline) {
      this.offline = true;
      this.app.error(`[${this.hostname}] Brineomatic unavailable (${reason}). Retrying in ${delay / 1000}s.`);
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.failure = undefined;
      this.connect();
    }, delay);
  }

  receivedTelemetry() {
    this.retryDelay = INITIAL_RETRY_MS;
    if (this.offline) {
      this.offline = false;
      this.app.debug(`[${this.hostname}] Brineomatic telemetry resumed`);
    }
  }

  startPolling(interval) {
    this.getUpdate();
    this.getStats();
    this.updateTimer = setInterval(() => this.getUpdate(), interval);
    this.statsTimer = setInterval(() => this.getStats(), 60000);
  }

  stopPolling() {
    clearInterval(this.updateTimer);
    clearInterval(this.statsTimer);
  }

  close() {
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    clearTimeout(this.connectTimer);
    this.stopPolling();
    super.close();
    this.ws = null;
    this.config = false;
    this.controlUpdate = null;
  }
}

module.exports = BoardConnection;
