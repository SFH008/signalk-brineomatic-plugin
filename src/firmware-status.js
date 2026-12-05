// Yarrboard forwards YBP print output as { debug: "..." } frames.
// Keep operational messages and exclude unrelated diagnostic output.
const operationalLine = /^(?:STARTUP|RUNNING|STOPPING|FLUSHING|Hardware Init (?:Start|OK|Failed)|Waiting for zero pressure\.|Membrane pressure timeout\.|Membrane Pressure off|Stepper homing (?:OK|failed\.)|Boost Pump (?:ON|OFF|Started|OK)|High Pressure Pump (?:ON|OFF|OK)|GD20 Pump (?:Enable|Disable)|Diverter Valve (?:Open|Closed)|Flush Valve (?:Open|Closed)|Pre Run Flush (?:Started|Complete)|(?:Membrane Pressure|Product Flowrate|Product Salinity) Error|Wait for (?:Membrane Pressure|Product Flowrate|Product Salinity|Flush Valve Off)|Flowrate OK|Salinity OK|Run Status: [A-Z][A-Z_0-9]*)$/;

module.exports = function recordFirmwareStatus(events, debug) {
  if (typeof debug !== "string")
    return;

  const timestamp = new Date().toISOString();
  for (const raw of debug.split(/\r?\n/)) {
    const message = raw.trim();
    if (operationalLine.test(message))
      events.unshift({ timestamp, message });
  }
  if (events.length > 40)
    events.length = 40;
};
