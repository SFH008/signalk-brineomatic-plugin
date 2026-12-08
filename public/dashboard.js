const root = "/plugins/signalk-brineomatic-plugin/watermakers";
if (window.self !== window.top)
  document.documentElement.classList.add("embedded");

const select = document.querySelector("#board");
const connection = document.querySelector("#connection");
const feedback = document.querySelector("#feedback");
const firmwareStatus = document.querySelector("#firmware-status");
const firmwareEvents = document.querySelector("#firmware-events");
const eventTime = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
const buttons = [...document.querySelectorAll("[data-action]")];
const startDialog = document.querySelector("#start-operation");
const startBoard = document.querySelector("#start-board");
const startUntilFull = document.querySelector("#start-until-full");
const tankFullDescription = document.querySelector("#tank-full-description");
const startHours = document.querySelector("#start-hours");
const startTimed = document.querySelector("#start-timed");
const manualDialog = document.querySelector("#manual-operation");
const manualOpen = document.querySelector("#manual-open");
const manualBack = document.querySelector("#manual-back");
const manualEnter = document.querySelector("#manual-enter");
const manualMode = document.querySelector("#manual-mode");
const manualWarning = document.querySelector("#manual-warning");
const manualFeedback = document.querySelector("#manual-feedback");
const manualTank = document.querySelector("#manual-tank");
const manualBattery = document.querySelector("#manual-battery");
const manualButtons = [...document.querySelectorAll("[data-actuator]")];
const manualLabels = {
  diverter_valve: ["To tank", "Overboard"],
  flush_valve: ["Closed", "Open"],
};
const confirmation = document.querySelector("#confirm-operation");
const confirmMessage = document.querySelector("#confirm-message");
const confirmSubmit = document.querySelector("#confirm-submit");
const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const units = (suffix, convert = (value) => value) => (value) => `${number.format(convert(value))} ${suffix}`;
const duration = (seconds) => {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remaining = String(total % 60).padStart(2, "0");
  return hours ? `${hours}h ${minutes}m` : `${minutes}m ${remaining}s`;
};

const groups = {
  controls: [
    ["Status", "status"],
    ["Runtime elapsed", "runtime_elapsed", duration],
    ["Run time remaining", "finish_countdown", duration],
    ["Next automatic flush", "next_flush_countdown", duration],
    ["Flush elapsed", "flush_elapsed", duration],
    ["Flush time remaining", "flush_countdown", duration],
    ["Last run", "run_result"],
    ["Last flush", "flush_result"],
  ],
  sensors: [
    ["Filter pressure", "filter_pressure", units("bar", (value) => value / 100000)],
    ["Membrane pressure", "membrane_pressure", units("bar", (value) => value / 100000)],
    ["Product salinity", "product_salinity|salinity", units("ppm")],
    ["Brine salinity", "brine_salinity", units("ppm")],
    ["Product flow", "product_flowrate|flowrate", units("L/h", (value) => value * 3600000)],
    ["Brine flow", "brine_flowrate", units("L/h", (value) => value * 3600000)],
    ["Total flow", "total_flowrate", units("L/h", (value) => value * 3600000)],
    ["Water temperature", "water_temperature", units("°C", (value) => value - 273.15)],
    ["Motor temperature", "motor_temperature", units("°C", (value) => value - 273.15)],
    ["Product volume", "volume", units("L", (value) => value * 1000)],
    ["Flush volume", "flush_volume", units("L", (value) => value * 1000)],
    ["Tank level", "tank_level", units("%", (value) => value * 100)],
  ],
  outputs: [
    ["Boost pump", "boost_pump_on", "On", "Off"],
    ["High-pressure pump", "high_pressure_pump_on", "On", "Off"],
    ["Diverter valve", "diverter_valve_open", "Open", "Closed"],
    ["Flush valve", "flush_valve_open", "Open", "Closed"],
    ["Cooling fan", "cooling_fan_on", "On", "Off"],
  ],
};

const tiles = Object.entries(groups).flatMap(([group, entries]) => entries.map(([label, field, format, off]) => {
  const tile = document.createElement("div");
  tile.className = "tile";
  const title = document.createElement("dt");
  const value = document.createElement("dd");
  title.textContent = label;
  tile.append(title, value);
  document.getElementById(group).append(tile);
  return { tile, value, fields: field.split("|"), format, off };
}));

let boards = [];
let pending = false;
let loadError = "";
let previousOptions = "";
let refreshId = 0;
let renderedEvents = "";
let startTarget;
let manualTarget;
const selected = () => boards.find((board) => String(board.index) === select.value);
const manualBoard = (board = selected()) =>
  board?.index === manualTarget?.index && board?.host === manualTarget?.host ? board : undefined;

function renderManual(board) {
  manualOpen.disabled = pending || !(board?.actions.manual || board?.actions.idle);
  if (!manualDialog.open)
    return;
  const target = manualBoard(board);
  const status = target?.telemetry.status;
  manualMode.textContent = status ? `Mode: ${status}` : "Waiting for live board status";
  manualBack.disabled = pending || !status;
  manualEnter.hidden = status === "MANUAL";
  manualWarning.hidden = status === "MANUAL";
  manualEnter.disabled = pending || !target?.actions.manual;
  for (const [element, level] of [[manualTank, target?.telemetry.tank_level], [manualBattery, target?.batteryLevel]]) {
    element.textContent = Number.isFinite(level) && level >= 0 && level <= 1
      ? `${number.format(level * 100)}%` : "No data";
  }
  for (const button of manualButtons) {
    const key = button.dataset.actuator;
    const state = target?.manualActuators?.[key];
    button.disabled = pending || !target?.actions.actuator || !state?.controllable;
    button.setAttribute("aria-checked", String(state?.active === true));
    const labels = manualLabels[key] ?? ["Off", "On"];
    button.querySelector("strong").textContent = typeof state?.active === "boolean"
      ? labels[+state.active] : "No data";
  }
}

function render() {
  const options = JSON.stringify(boards.map(({ index, name, host }) => [index, name, host]));
  if (options !== previousOptions) {
    const current = select.selectedOptions[0]?.dataset.host;
    select.replaceChildren(...boards.map(({ index, name, host }) => {
      const option = new Option(name || host, index);
      option.dataset.host = host;
      return option;
    }));
    const match = boards.find((board) => board.host === current);
    if (match)
      select.value = match.index;
    previousOptions = options;
  }
  select.disabled = pending || boards.length < 2;
  const board = selected();
  const status = loadError || (board?.live ? "Live telemetry" :
    board ? "Waiting for live board data" : "No watermaker boards configured");
  if (connection.textContent !== status)
    connection.textContent = status;
  connection.dataset.tone = board?.live ? "green" : "orange";
  for (const button of buttons)
    button.disabled = pending || !board?.actions[button.dataset.action];
  renderManual(board);
  if (startTarget) {
    const ready = board?.index === startTarget.index && board?.host === startTarget.host && board.actions.start;
    startUntilFull.disabled = !ready || !board.canRunUntilFull;
    startTimed.disabled = !ready;
    tankFullDescription.textContent = board?.canRunUntilFull
      ? "Run until the tank reaches its configured full level."
      : "Requires a valid tank level and the board’s tank-full check.";
  }

  const events = board?.firmwareEvents ?? [];
  const message = !board ? "No board selected" : board.live
    ? (events.length ? "" : "Waiting for firmware messages")
    : (events.length ? "Board offline · showing last received messages" : "Waiting for the board");
  if (firmwareStatus.textContent !== message)
    firmwareStatus.textContent = message;
  const eventKey = JSON.stringify(events);
  if (eventKey !== renderedEvents) {
    firmwareEvents.replaceChildren(...events.map(({ timestamp, message }) => {
      const item = document.createElement("li");
      const time = document.createElement("time");
      const text = document.createElement("span");
      time.dateTime = timestamp;
      time.textContent = eventTime.format(new Date(timestamp));
      text.textContent = message;
      item.append(time, text);
      return item;
    }));
    firmwareEvents.scrollTop = 0;
    renderedEvents = eventKey;
  }

  for (const { tile, value, fields, format, off } of tiles) {
    const raw = fields.map((field) => board?.telemetry[field]).find((entry) => entry != null);
    let text = "—";
    let tone = "";
    if (off && (typeof raw === "boolean" || raw === 0 || raw === 1)) {
      text = raw ? format : off;
      tone = raw ? "green" : "";
    } else if (typeof format === "function" && Number.isFinite(raw) &&
      (format !== duration || raw >= 0)) {
      text = format(raw);
    } else if (!format && typeof raw === "string") {
      text = raw.replaceAll("_", " ");
      if (raw.startsWith("ERR"))
        tone = "red";
      else if (raw === "RUNNING")
        tone = "green";
      else if (raw === "FLUSHING")
        tone = "teal";
    }
    if (value.textContent !== text)
      value.textContent = text;
    value.dataset.tone = tone;
    tile.hidden = fields[0] === "boost_pump_on" && raw == null;
  }
}

async function refresh() {
  const id = ++refreshId;
  try {
    const response = await fetch(root, { signal: AbortSignal.timeout(4500) });
    if (!response.ok)
      throw new Error(response.status === 401 || response.status === 403
        ? "Sign in to Signal K to view watermakers" : "Signal K telemetry unavailable");
    const result = await response.json();
    if (id !== refreshId)
      return;
    boards = result;
    loadError = "";
  } catch (error) {
    if (id !== refreshId)
      return;
    boards = [];
    loadError = error.name === "TimeoutError" || error instanceof TypeError
      ? "Signal K connection unavailable" : error.message;
  }
  render();
}

function announce(text, tone) {
  const element = manualDialog.open ? manualFeedback : feedback;
  element.hidden = false;
  element.textContent = text;
  element.dataset.tone = tone;
}

select.addEventListener("change", () => {
  feedback.hidden = true;
  render();
});

async function confirmOperation(label, board) {
  confirmation.returnValue = "";
  confirmMessage.textContent = `${label} watermaker on ${board.name || board.host}?`;
  confirmSubmit.textContent = label;
  confirmation.showModal();
  await new Promise((resolve) => confirmation.addEventListener("close", resolve, { once: true }));
  return confirmation.returnValue === "confirm";
}

startDialog.querySelector("form").addEventListener("submit", (event) => {
  if (event.submitter?.value !== "duration")
    return;
  const durationMs = Math.round(startHours.valueAsNumber * 3600000);
  if (!Number.isInteger(durationMs) || durationMs < 1 || durationMs > 2147483647) {
    event.preventDefault();
    startHours.setCustomValidity("Enter a positive duration of up to 596 hours.");
    startHours.reportValidity();
  }
});
startHours.addEventListener("input", () => startHours.setCustomValidity(""));
startUntilFull.addEventListener("click", () => startDialog.close("tank-full"));

async function chooseStartMode(board) {
  startTarget = board;
  startDialog.returnValue = "";
  startHours.value = "";
  startHours.setCustomValidity("");
  startBoard.textContent = board.name || board.host;
  render();
  startDialog.showModal();
  await new Promise((resolve) => startDialog.addEventListener("close", resolve, { once: true }));
  startTarget = undefined;
  if (startDialog.returnValue === "tank-full")
    return { mode: "tank-full" };
  if (startDialog.returnValue === "duration")
    return { mode: "duration", durationMs: Math.round(startHours.valueAsNumber * 3600000) };
  return null;
}

for (const button of buttons) {
  button.addEventListener("click", async () => {
    const board = selected();
    const { action } = button.dataset;
    if (pending || !board?.actions[action])
      return;
    let options;
    if (action !== "stop") {
      if (confirmation.open || startDialog.open)
        return;
      if (action === "start") {
        options = await chooseStartMode(board);
        if (!options)
          return;
      } else if (!await confirmOperation(button.textContent, board)) {
        return;
      }
      const current = selected();
      if (pending || current?.host !== board.host || current?.index !== board.index || !current.actions[action])
        return;
    }
    await sendCommand(board, action, options);
  });
}

async function sendCommand(board, action, options) {
  if (pending || !board?.actions[action])
    return false;
  pending = true;
  announce("Waiting for the watermaker to acknowledge…", "teal");
  render();
  try {
    const response = await fetch(`${root}/${board.index}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: board.host, ...options }),
      signal: AbortSignal.timeout(8000),
    });
    if (response.status === 401 || response.status === 403)
      throw new Error("Sign in to Signal K with write access to send commands.");
    const result = await response.json();
    if (!response.ok)
      throw new Error(result.message);
    announce(result.message, "green");
    return true;
  } catch (error) {
    announce(error.name === "TimeoutError" || error instanceof TypeError
      ? "Command result unavailable. Check watermaker status before retrying." : error.message, "red");
    return false;
  } finally {
    await refresh();
    pending = false;
    render();
  }
}

manualOpen.addEventListener("click", () => {
  manualTarget = selected();
  manualFeedback.hidden = true;
  manualDialog.showModal();
  render();
});
manualEnter.addEventListener("click", () => sendCommand(manualBoard(), "manual"));
manualBack.addEventListener("click", async () => {
  const board = manualBoard();
  if (!board?.actions.idle || await sendCommand(board, "idle"))
    manualDialog.close();
});
manualDialog.addEventListener("cancel", (event) => {
  if (pending || manualBoard()?.telemetry.status === "MANUAL")
    event.preventDefault();
});
manualDialog.addEventListener("close", () => { manualTarget = undefined; });
for (const button of manualButtons) {
  button.addEventListener("click", () => {
    const board = manualBoard();
    const actuator = button.dataset.actuator;
    const state = board?.manualActuators?.[actuator];
    if (state?.controllable)
      sendCommand(board, "actuator", { actuator, active: !state.active });
  });
}

async function poll() {
  if (!pending)
    await refresh();
  window.setTimeout(poll, 1000);
}

poll();
