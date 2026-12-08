const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const createPlugin = require("../src/index");
const { createFakeApp, collectDeltas, collectMetas } = require("./helpers");

// Assert two numbers are equal within a small tolerance (unit conversions go
// through float division/multiplication, so exact equality is fragile).
function close(actual, expected, msg) {
  assert.ok(
    Math.abs(actual - expected) < 1e-6,
    `${msg || ""} expected ~${expected}, got ${actual}`,
  );
}

test("backs off an unreachable board and cancels retries when stopped", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const app = createFakeApp();
  const plugin = createPlugin(app);
  const board = plugin.createYarrboard("wm.local");
  let attempts = 0;
  board.connect = () => {
    attempts++;
    board._onerror({ error: { code: "ECONNREFUSED" } });
    board._onclose({ code: 1006 });
  };
  board.start();
  assert.equal(attempts, 1);
  assert.equal(board.status(), "RETRYING");
  assert.equal(app.errors.length, 1);
  assert.match(app.errors[0], /ECONNREFUSED/);
  for (const delay of [5000, 10000, 20000, 40000, 60000, 60000]) {
    const previous = attempts;
    t.mock.timers.tick(delay - 1);
    assert.equal(attempts, previous);
    t.mock.timers.tick(1);
    assert.equal(attempts, previous + 1);
  }
  assert.equal(app.errors.length, 1);
  board.receivedTelemetry();
  assert.equal(board.retryDelay, 5000);
  assert.equal(board.offline, false);
  board.close();
  t.mock.timers.tick(120000);
  assert.equal(attempts, 7);
  assert.equal(board.status(), "IDLE");
});

test("records recent operational messages from firmware WebSocket debug frames", () => {
  const plugin = createPlugin(createFakeApp());
  const first = plugin.createYarrboard("first.local");
  const second = plugin.createYarrboard("second.local");
  first._onmessage({ data: JSON.stringify({ debug: "Boost Pump Started\r\nUnrelated diagnostic\nHigh Pressure Pump ON" }) });
  assert.deepEqual(first.firmwareEvents.map(({ message }) => message), [
    "High Pressure Pump ON",
    "Boost Pump Started",
  ]);
  assert.ok(Number.isFinite(Date.parse(first.firmwareEvents[0].timestamp)));
  assert.deepEqual(second.firmwareEvents, []);

  for (let i = 0; i < 50; i++)
    first.onmessage({ debug: `Run Status: ERR_TEST_${i}` });
  assert.equal(first.firmwareEvents.length, 40);
  assert.equal(first.firmwareEvents[0].message, "Run Status: ERR_TEST_49");

  plugin.connections.push(first);
  const routes = {};
  plugin.registerWithRouter({ get: (path, handler) => { routes[path] = handler; }, post: () => {} });
  let payload;
  const response = { set: () => response, json: (body) => { payload = body; } };
  routes["/watermakers"]({}, response);
  const [board] = payload;
  assert.equal(board.live, false);
  assert.deepEqual(board.firmwareEvents, first.firmwareEvents);
});

test("validates dashboard Start modes and sends the firmware duration in milliseconds", () => {
  const app = createFakeApp();
  app.getSelfPath = () => undefined;
  app.registerPutHandler = () => {};
  const plugin = createPlugin(app);
  const board = plugin.createYarrboard("wm.local");
  board.ws = Object.assign(new EventEmitter(), { readyState: 1 });
  const sent = [];
  board.ws.send = (text) => sent.push(JSON.parse(text));
  board.config = { config: { brineomatic: {
    tank_level_sensor_type: "API",
    enable_tank_level_full_check: true,
  } } };
  plugin.connections.push(board);
  const routes = {};
  plugin.registerWithRouter({
    get: (path, handler) => { routes[path] = handler; },
    post: (path, handler) => { routes[path] = handler; },
  });
  const response = {
    set: () => response,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  const update = (level) => board.onmessage({ msg: "update", brineomatic: true, status: "IDLE", tank_level: level });
  const send = (payload) => {
    response.code = undefined;
    routes["/watermakers/:index/:action"]({
      is: () => true,
      params: { index: "0", action: "start" },
      body: { host: "wm.local", ...payload },
    }, response);
  };

  update(-1);
  routes["/watermakers"]({}, response);
  assert.equal(response.body[0].canRunUntilFull, false);
  send({ mode: "tank-full" });
  assert.equal(response.code, 409);

  for (const durationMs of [0, -1, 0.1, "1000", 2147483648]) {
    send({ mode: "duration", durationMs });
    assert.equal(response.code, 400);
  }
  assert.equal(sent.length, 0);
  send({ mode: "duration", durationMs: 12600000 });
  assert.deepEqual(sent[0], { cmd: "start_watermaker", duration: 12600000, msgid: 1 });
  board.onmessage({ msgid: 1, status: "ok" });
  assert.equal(response.code, 200);

  update(0.44);
  routes["/watermakers"]({}, response);
  assert.equal(response.body[0].canRunUntilFull, true);
  send({ mode: "tank-full" });
  assert.deepEqual(sent[1], { cmd: "start_watermaker", msgid: 2 });
  board.onmessage({ msgid: 2, status: "ok" });
  update(0.44);
  board.config.config.brineomatic.enable_tank_level_full_check = false;
  send({ mode: "tank-full" });
  assert.equal(response.code, 409);
  assert.equal(sent.length, 2);
});

test("manual commands require fresh board state and allow only configured actuators", () => {
  const app = createFakeApp();
  app.getSelfPath = () => undefined;
  app.registerPutHandler = () => {};
  const plugin = createPlugin(app);
  const board = plugin.createYarrboard("wm.local");
  board.ws = Object.assign(new EventEmitter(), { readyState: 1 });
  const sent = [];
  board.ws.send = (text) => sent.push(JSON.parse(text));
  board.config = { config: { brineomatic: {
    boost_pump_control: "RELAY",
    high_pressure_pump_control: "MODBUS",
    diverter_valve_control: "DUAL_RELAYS",
    flush_valve_control: "SERVO",
    cooling_fan_control: "RELAY",
  } } };
  plugin.connections.push(board);
  const routes = {};
  plugin.registerWithRouter({
    get: (path, handler) => { routes[path] = handler; },
    post: (path, handler) => { routes[path] = handler; },
  });
  const response = {
    set: () => response,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  const update = (status) => board.onmessage({
    msg: "update", brineomatic: true, status, battery_level: 0.75,
    boost_pump_on: false, high_pressure_pump_on: false, diverter_valve_open: true,
    flush_valve_open: false, cooling_fan_on: true,
  });
  const send = (action, options) => {
    response.code = undefined;
    routes["/watermakers/:index/:action"]({
      is: () => true,
      params: { index: "0", action },
      body: { host: "wm.local", ...options },
    }, response);
  };
  const acknowledge = () => {
    board.onmessage({ msgid: sent.at(-1).msgid, status: "ok" });
    assert.equal(response.code, 200);
  };

  send("manual");
  assert.equal(response.code, 503);
  update("IDLE");
  send("actuator", { actuator: "boost_pump", active: true });
  assert.equal(response.code, 409);
  send("manual");
  assert.equal(sent.at(-1).cmd, "manual_watermaker");
  acknowledge();
  send("actuator", { actuator: "boost_pump", active: true });
  assert.equal(response.code, 503);

  update("MANUAL");
  routes["/watermakers"]({}, response);
  assert.equal(response.body[0].batteryLevel, 0.75);
  assert.deepEqual(response.body[0].manualActuators.diverter_valve, { active: true, controllable: true });
  send("actuator", { actuator: "tank_level", active: true });
  assert.equal(response.code, 400);
  for (const [actuator, active, expected] of [
    ["boost_pump", true, "ON"], ["high_pressure_pump", true, "ON"],
    ["diverter_valve", false, "CLOSE"], ["flush_valve", true, "OPEN"], ["cooling_fan", false, "OFF"],
  ]) {
    update("MANUAL");
    send("actuator", { actuator, active });
    assert.equal(sent.at(-1).cmd, "set_watermaker");
    assert.equal(sent.at(-1)[actuator], expected);
    acknowledge();
  }
  update("MANUAL");
  board.config.config.brineomatic.boost_pump_control = "MANUAL";
  send("actuator", { actuator: "boost_pump", active: true });
  assert.equal(sent.at(-1).boost_pump, "ON");
  acknowledge();
  update("MANUAL");
  board.config.config.brineomatic.boost_pump_control = "NONE";
  send("actuator", { actuator: "boost_pump", active: true });
  assert.equal(response.code, 409);

  board.config = {};
  routes["/watermakers"]({}, response);
  assert.equal(response.body[0].manualActuators.boost_pump.controllable, true);
  send("actuator", { actuator: "boost_pump", active: true });
  assert.equal(sent.at(-1).boost_pump, "ON");
  acknowledge();
  update("MANUAL");
  board.config.has_boost_pump = false;
  send("actuator", { actuator: "boost_pump", active: true });
  assert.equal(response.code, 409);

  send("idle");
  assert.equal(sent.at(-1).cmd, "idle_watermaker");
  acknowledge();
  update("IDLE");
  send("idle");
  assert.equal(response.code, 409);
  assert.equal(sent.length, 9);
});

test("plugin metadata and schema", () => {
  const plugin = createPlugin(createFakeApp());

  assert.equal(plugin.id, "signalk-brineomatic-plugin");
  assert.equal(plugin.name, "Brineomatic");
  assert.equal(typeof plugin.start, "function");
  assert.equal(typeof plugin.stop, "function");

  const config = plugin.schema.properties.config;
  assert.equal(config.type, "array");
  const props = config.items.properties;
  assert.equal(props.host.default, "brineomatic.local");
  assert.equal(props.use_ssl.default, false);
  assert.equal(props.update_interval.default, 1000);
  assert.equal(props.require_login.default, false);
  assert.equal(props.enable_n2k.default, false);
  assert.equal(props.enable_proxy.default, false);
  assert.equal(props.proxy_port.default, 3200);
  assert.equal(props.water_temperature_path.default, "");
  assert.equal(props.motor_temperature_path.default, "");
  assert.equal(props.tank_level_path.default, "");
  assert.equal(props.battery_level_path.default, "");
});

test("exposes the Freeboard dashboard while the plugin is running", async () => {
  const app = createFakeApp();
  const providers = [];
  app.registerResourceProvider = (provider) => providers.push(provider);
  const plugin = createPlugin(app);
  plugin.start({});

  assert.equal(providers.length, 1);
  const [provider] = providers;
  assert.equal(provider.type, "plotterExtensions");
  const { methods } = provider;
  const { [plugin.id]: manifest } = await methods.listResources();
  const [button] = manifest.buttons;
  const [panel] = manifest.panels;
  assert.equal(manifest.version, require("../package.json").version);
  assert.equal(button.slot, "mapToolbar");
  assert.equal(button.action.type, "toggleWindow");
  assert.deepEqual(button.action.geometry, { anchor: "top-right", width: 1120, height: 820 });
  assert.equal(button.action.panel, panel.id);
  assert.equal(panel.url, `/${plugin.id}/dashboard.html`);
  assert.equal(await methods.getResource(plugin.id), manifest);
  await assert.rejects(methods.getResource("unknown"), /No such/);
  await assert.rejects(methods.setResource(), /read-only/);
  await assert.rejects(methods.deleteResource(), /read-only/);

  plugin.stop();
  assert.deepEqual(await methods.listResources(), {});
  await assert.rejects(methods.getResource(plugin.id), /No such/);
  plugin.start({});
  assert.equal(providers.length, 2);
  assert.deepEqual(await providers[1].methods.listResources(), { [plugin.id]: manifest });
  plugin.stop();
});

test("SignalK -> board sensor forwarding", async (t) => {
  // Stand-in for a yarrboard connection that records set_watermaker sends.
  function createFakeBoard(overrides = {}) {
    return {
      hostname: "wm.local",
      update_interval: 1000,
      open: true,
      sent: [],
      isOpen() {
        return this.open;
      },
      send(msg, requireConfirmation) {
        this.sent.push({ msg, requireConfirmation });
      },
      ...overrides,
    };
  }

  await t.test("blank or missing paths subscribe to nothing", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);

    plugin.startSensorSubscriptions(createFakeBoard(), {
      water_temperature_path: "  ",
      tank_level_path: "",
    });

    assert.deepEqual(app.selfStreams, {});
    assert.equal(plugin.unsubscribes.length, 0);
  });

  await t.test("forwards values, converting temperatures from K to °C", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const board = createFakeBoard();

    plugin.startSensorSubscriptions(board, {
      water_temperature_path: "environment.water.temperature",
      motor_temperature_path: "propulsion.main.temperature",
      tank_level_path: "tanks.freshWater.0.currentLevel",
      battery_level_path: "electrical.batteries.0.capacity.stateOfCharge",
    });

    app.pushSelfValue("environment.water.temperature", 298.15);
    app.pushSelfValue("propulsion.main.temperature", 313.15);
    app.pushSelfValue("tanks.freshWater.0.currentLevel", 0.75);
    app.pushSelfValue("electrical.batteries.0.capacity.stateOfCharge", 0.9);

    assert.equal(board.sent.length, 4);
    for (const { msg, requireConfirmation } of board.sent) {
      assert.equal(msg.cmd, "set_watermaker");
      assert.equal(requireConfirmation, false);
    }
    close(board.sent[0].msg.water_temperature, 25, "water temp");
    close(board.sent[1].msg.motor_temperature, 40, "motor temp");
    assert.equal(board.sent[2].msg.tank_level, 0.75);
    assert.equal(board.sent[3].msg.battery_level, 0.9);
  });

  await t.test("rate-limits each sensor to the board's update interval", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const board = createFakeBoard();

    plugin.startSensorSubscriptions(board, { tank_level_path: "tanks.freshWater.0.currentLevel" });

    app.pushSelfValue("tanks.freshWater.0.currentLevel", 0.5);
    app.pushSelfValue("tanks.freshWater.0.currentLevel", 0.51);

    assert.equal(board.sent.length, 1);
    assert.equal(board.sent[0].msg.tank_level, 0.5);
  });

  await t.test("ignores non-numeric values", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const board = createFakeBoard();

    plugin.startSensorSubscriptions(board, { tank_level_path: "tanks.freshWater.0.currentLevel" });

    app.pushSelfValue("tanks.freshWater.0.currentLevel", null);
    app.pushSelfValue("tanks.freshWater.0.currentLevel", "half");
    app.pushSelfValue("tanks.freshWater.0.currentLevel", NaN);

    assert.equal(board.sent.length, 0);
  });

  await t.test("does not queue values while the board is disconnected", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const board = createFakeBoard({ open: false });

    plugin.startSensorSubscriptions(board, { tank_level_path: "tanks.freshWater.0.currentLevel" });

    app.pushSelfValue("tanks.freshWater.0.currentLevel", 0.5);

    assert.equal(board.sent.length, 0);
  });

  await t.test("stop() unsubscribes from the SignalK streams", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const board = createFakeBoard();

    plugin.startSensorSubscriptions(board, { tank_level_path: "tanks.freshWater.0.currentLevel" });
    assert.equal(plugin.unsubscribes.length, 1);

    plugin.stop();

    assert.equal(plugin.unsubscribes.length, 0);
    app.pushSelfValue("tanks.freshWater.0.currentLevel", 0.5);
    assert.equal(board.sent.length, 0);
  });
});

test("registerWithRouter serves /boards", async (t) => {
  await t.test("returns [] before the proxies are started", () => {
    const plugin = createPlugin(createFakeApp());
    const routes = {};
    plugin.registerWithRouter({ get: (p, h) => (routes[p] = h), post: () => {} });

    let sent;
    routes["/boards"]({}, { json: (v) => (sent = v) });
    assert.deepEqual(sent, []);
  });

  await t.test("delegates to boardProxies.boards() once started", () => {
    const plugin = createPlugin(createFakeApp());
    plugin.boardProxies = { boards: () => [{ host: "wm.local", proxy_port: 3200 }] };
    const routes = {};
    plugin.registerWithRouter({ get: (p, h) => (routes[p] = h), post: () => {} });

    let sent;
    routes["/boards"]({}, { json: (v) => (sent = v) });
    assert.deepEqual(sent, [{ host: "wm.local", proxy_port: 3200 }]);
  });

  await t.test("registers at readonly access when the server supports it", () => {
    const plugin = createPlugin(createFakeApp());
    const levels = {};
    const adminRoutes = [];
    plugin.registerWithRouter({
      get: (p) => adminRoutes.push(p),
      access: (level) => ({
        get: (p) => ((levels[level] ||= []).push(p)),
        post: (p) => ((levels[level] ||= []).push(p)),
      }),
    });

    assert.deepEqual(levels, {
      readonly: ["/watermakers", "/boards"],
      readwrite: ["/watermakers/:index/:action"],
    });
    assert.deepEqual(adminRoutes, []);
  });
});

test("getOpenApi documents the routes registerWithRouter mounts", () => {
  const plugin = createPlugin(createFakeApp());
  const openApi = plugin.getOpenApi();

  assert.equal(openApi.openapi, "3.0.3");
  assert.equal(openApi.servers[0].url, `/plugins/${plugin.id}`);
  assert.equal(openApi.info.version, require("../package.json").version);

  const routes = [];
  plugin.registerWithRouter({
    get: (p) => routes.push(p),
    post: (p) => routes.push(p.replace(/:(\w+)/g, "{$1}")),
  });
  assert.deepEqual(Object.keys(openApi.paths).sort(), routes.sort());
});

test("createYarrboard", async (t) => {
  await t.test("derives board name/path and wires the bus", () => {
    const plugin = createPlugin(createFakeApp());
    const yb = plugin.createYarrboard("wm.local", "admin", "admin", false, false, 2000);

    assert.equal(yb.hostname, "wm.local");
    assert.equal(yb.boardname, "wm");
    assert.equal(yb.getMainBoardPath(), "watermaker.wm");
    assert.equal(yb.update_interval, 2000);
    assert.equal(yb.bus, plugin.bus);
  });

  await t.test("onmessage routes status errors and successes to the app", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.onmessage({ msg: "status", status: "error", message: "overheated" });
    yb.onmessage({ msg: "status", status: "success", message: "all good" });

    assert.deepEqual(app.pluginErrors, ["[wm.local] overheated"]);
    assert.deepEqual(app.statuses, ["[wm.local] all good"]);
  });

  await t.test("onmessage routes config messages into handleConfig", () => {
    const plugin = createPlugin(createFakeApp());
    const yb = plugin.createYarrboard("wm.local");

    yb.onmessage({ msg: "config", firmware_version: "9.9.9" });
    assert.equal(yb.config.firmware_version, "9.9.9");
  });

  await t.test("handleUpdate is ignored until a config has arrived", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.handleUpdate({ brineomatic: true, salinity: 100 });
    assert.equal(app.messages.length, 0, "no deltas before config");
  });

  await t.test("handleConfig publishes board metadata and config deltas", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.handleConfig({
      brineomatic: true,
      firmware_version: "1.2.3",
      hardware_version: "rev-a",
      name: "My Watermaker",
      uuid: "abcd-1234",
      use_ssl: false,
      status: "IDLE",
    });

    const deltas = collectDeltas(app);
    const metas = collectMetas(app);

    assert.equal(deltas["watermaker.wm.board.firmware_version"], "1.2.3");
    assert.equal(deltas["watermaker.wm.board.hardware_version"], "rev-a");
    assert.equal(deltas["watermaker.wm.board.name"], "My Watermaker");
    assert.equal(deltas["watermaker.wm.board.uuid"], "abcd-1234");
    assert.equal(deltas["watermaker.wm.board.hostname"], "wm.local");
    assert.equal(deltas["watermaker.wm.status"], "IDLE");

    assert.equal(metas["watermaker.wm.motor_temperature"].units, "K");
    assert.equal(metas["watermaker.wm.flowrate"].units, "m3/s");
    assert.equal(metas["watermaker.wm.membrane_pressure"].units, "Pa");
    assert.ok(metas["watermaker.wm.status"].description);
  });

  await t.test("handleConfig reads nested board fields from schema_version 2 configs", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    // firmware 2.8.0+ nests identity fields under config.* sections
    yb.handleConfig({
      msg: "config",
      config: {
        schema_version: 2,
        app: { firmware_version: "2.8.0", hardware_version: "BRINEOMATIC_REV_C" },
        config: { name: "Brineomatic" },
        network: { uuid: "901AE54EB580" },
        http: { ssl_enabled: false },
      },
    });

    const deltas = collectDeltas(app);

    assert.equal(deltas["watermaker.wm.board.firmware_version"], "2.8.0");
    assert.equal(deltas["watermaker.wm.board.hardware_version"], "BRINEOMATIC_REV_C");
    assert.equal(deltas["watermaker.wm.board.name"], "Brineomatic");
    assert.equal(deltas["watermaker.wm.board.uuid"], "901AE54EB580");
    assert.equal(deltas["watermaker.wm.board.use_ssl"], false);
    assert.equal(app.errors.length, 0, "no missing-field errors are logged");
  });

  await t.test("handleUpdate converts units into SignalK base units", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.handleConfig({ brineomatic: true }); // sets this.config so updates flow
    app.messages = []; // ignore the config batch; focus on the update

    yb.handleUpdate({
      brineomatic: true,
      status: "RUNNING",
      motor_temperature: 40, // °C -> K
      water_temperature: 25, // °C -> K
      flowrate: 3600000, // mL/h -> m3/s
      product_flowrate: 1800000,
      brine_flowrate: 900000,
      total_flowrate: 3600000,
      volume: 1000, // L(mL?) -> m3 (*0.001)
      flush_volume: 500,
      salinity: 300, // passthrough (PPM)
      filter_pressure: 2, // bar -> Pa (*100000)
      membrane_pressure: 55,
      tank_level: 0.5, // passthrough (ratio)
      boost_pump_on: true,
      high_pressure_pump_on: false,
      cooling_fan_on: true,
      next_flush_countdown: 5000, // ms -> s (round)
      runtime_elapsed: 123456,
      finish_countdown: 60000,
      flush_elapsed: 1500,
      flush_countdown: 2500,
      pickle_elapsed: 1000,
      depickle_countdown: 4000,
    });

    const d = collectDeltas(app);

    close(d["watermaker.wm.motor_temperature"], 313.15, "motor temp");
    close(d["watermaker.wm.water_temperature"], 298.15, "water temp");
    close(d["watermaker.wm.flowrate"], 1, "flowrate");
    close(d["watermaker.wm.product_flowrate"], 0.5, "product flowrate");
    close(d["watermaker.wm.brine_flowrate"], 0.25, "brine flowrate");
    close(d["watermaker.wm.total_flowrate"], 1, "total flowrate");
    close(d["watermaker.wm.volume"], 1, "volume");
    close(d["watermaker.wm.flush_volume"], 0.5, "flush volume");
    close(d["watermaker.wm.filter_pressure"], 200000, "filter pressure");
    close(d["watermaker.wm.membrane_pressure"], 5500000, "membrane pressure");

    assert.equal(d["watermaker.wm.status"], "RUNNING");
    assert.equal(d["watermaker.wm.salinity"], 300);
    assert.equal(d["watermaker.wm.tank_level"], 0.5);
    assert.equal(d["watermaker.wm.boost_pump_on"], true);
    assert.equal(d["watermaker.wm.high_pressure_pump_on"], false);
    assert.equal(d["watermaker.wm.cooling_fan_on"], true);

    assert.equal(d["watermaker.wm.next_flush_countdown"], 5);
    assert.equal(d["watermaker.wm.runtime_elapsed"], 123);
    assert.equal(d["watermaker.wm.finish_countdown"], 60);
    assert.equal(d["watermaker.wm.flush_elapsed"], 2); // round(1.5)
    assert.equal(d["watermaker.wm.flush_countdown"], 3); // round(2.5)
    assert.equal(d["watermaker.wm.pickle_elapsed"], 1);
    assert.equal(d["watermaker.wm.depickle_countdown"], 4);
  });

  await t.test("handleUpdate records optional bus_voltage and uptime", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.handleConfig({ brineomatic: true });
    app.messages = [];

    yb.handleUpdate({ brineomatic: true, bus_voltage: 13.2, uptime: 5_000_000 });

    const d = collectDeltas(app);
    assert.equal(d["watermaker.wm.board.bus_voltage"], 13.2);
    assert.equal(d["watermaker.wm.board.uptime"], 5); // us -> s (round)
  });

  await t.test("publishes PGN 130567 on config and update when N2K is enabled", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");
    yb.n2k = new (require("../src/n2k-publisher").N2KPublisher)(app);

    yb.handleConfig({ brineomatic: true, status: "IDLE" });
    assert.equal(app.emitted.length, 1, "config publishes a PGN");

    yb.handleUpdate({ brineomatic: true, status: "RUNNING", boost_pump_on: true, runtime_elapsed: 3600000 });
    assert.equal(app.emitted.length, 2, "update publishes a PGN");

    const pgn = app.emitted[1].msg;
    assert.equal(app.emitted[1].event, "nmea2000JsonOut");
    assert.equal(pgn.pgn, 130567);
    assert.equal(pgn.watermakerOperatingState, "Running");
    assert.equal(pgn.lowPressurePumpStatus, "Yes");
    assert.equal(pgn.runTime, 3600);
  });

  await t.test("does not publish to N2K by default", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.handleConfig({ brineomatic: true, status: "IDLE" });
    yb.handleUpdate({ brineomatic: true, status: "RUNNING" });

    assert.equal(app.emitted.length, 0);
  });

  await t.test("does not emit brineomatic deltas when the payload lacks brineomatic", () => {
    const app = createFakeApp();
    const plugin = createPlugin(app);
    const yb = plugin.createYarrboard("wm.local");

    yb.handleConfig({ brineomatic: true });
    app.messages = [];

    yb.handleUpdate({ salinity: 123 }); // no brineomatic key
    const d = collectDeltas(app);
    assert.equal(d["watermaker.wm.salinity"], undefined);
  });
});

test("plugin start/stop lifecycle", () => {
  const app = createFakeApp();
  const plugin = createPlugin(app);

  // Replace the real connection factory so start() opens no sockets.
  const started = [];
  const closed = [];
  plugin.createYarrboard = (host) => ({
    hostname: host,
    boardname: host.split(".")[0],
    config: { name: `cfg-${host}` },
    update_interval: 1000,
    isOpen() {
      return true;
    },
    send() {},
    start() {
      started.push(host);
    },
    close() {
      closed.push(host);
    },
    status() {
      return "CONNECTED";
    },
  });

  plugin.start({
    config: [
      {
        host: "wm.local",
        use_ssl: false,
        proxy_port: 3200,
        enable_proxy: false,
        update_interval: 1000,
        tank_level_path: "tanks.freshWater.0.currentLevel",
        enable_n2k: true,
      },
    ],
  });

  assert.deepEqual(started, ["wm.local"]);
  assert.equal(plugin.connections.length, 1);
  assert.ok(plugin.connections[0].n2k, "start() attached an N2K publisher (enable_n2k: true)");
  assert.equal(plugin.unsubscribes.length, 1, "start() subscribed to the configured sensor path");
  assert.ok(plugin.boardProxies, "a BoardProxyManager is created");
  // enable_proxy was false, so no proxy is running.
  assert.deepEqual(plugin.boardProxies.boards(), []);

  plugin.stop();

  assert.deepEqual(closed, ["wm.local"]);
  assert.equal(plugin.connections.length, 0);
  assert.equal(plugin.unsubscribes.length, 0);
  assert.equal(plugin.boardProxies, null);
});

test("start() completes with schema defaults (no config array)", () => {
  const app = createFakeApp();
  const plugin = createPlugin(app);

  // SignalK scores the plugin by starting it with only schema defaults applied.
  // The config array has no default, so options.config is undefined — start()
  // must complete instead of throwing "config is not iterable".
  assert.doesNotThrow(() => plugin.start({}));

  assert.equal(plugin.connections.length, 0);
  assert.ok(plugin.boardProxies, "a BoardProxyManager is still created");
  assert.deepEqual(plugin.boardProxies.boards(), []);

  plugin.stop();
});
