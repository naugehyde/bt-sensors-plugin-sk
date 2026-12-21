"use strict";

// Regression test for sensor_classes/UFrigo.js using a real query (0x01) reply
// captured over BlueZ from a U-Frigo "AK1-00C00000B34B" (single zone) on
// 2026-11-28. At capture time the fridge's own display/app showed: on, Eco,
// target -18 C, inside -16 C; supply 12.8 V.

const test = require("node:test");
const assert = require("node:assert/strict");

const UFrigo = require("../sensor_classes/UFrigo.js");
const { buildFrame, checkSum, queryPayload } = UFrigo;

const REAL_FRAME = Buffer.from(
  "fefe2101" + // header, len 0x21, cmd 0x01 (query reply)
    "000101" + "02ee14ec0200000000fd00f0640c08" + // payload 0x00-0x11 (single-zone fields)
    "000000000000000000000100" + // payload 0x12-0x1D (right zone, zeroed)
    "0678", // checksum
  "hex"
);
const PAYLOAD = queryPayload(REAL_FRAME);

async function buildSensor(config = {}) {
  const sensor = new UFrigo(
    {},
    { currentProperties: { Name: "AK1-00C00000B34B", Address: "4B:B3:00:00:C0:00" }, ...config }
  );
  sensor.initSchema();
  return sensor;
}

const read = (sensor, tag, payload = PAYLOAD) => sensor.getPath(tag).read(payload);

test("captured frame has the documented shape and checksum", () => {
  assert.equal(REAL_FRAME.length, 36);
  assert.equal(REAL_FRAME[2], REAL_FRAME.length - 3, "length byte");
  assert.equal(REAL_FRAME[3], 0x01, "query reply");
  assert.ok(checkSum(REAL_FRAME));
  const corrupt = Buffer.from(REAL_FRAME);
  corrupt[18] ^= 0xff;
  assert.ok(!checkSum(corrupt));
});

test("builds the command frames seen on the wire", () => {
  assert.equal(buildFrame(0x01).toString("hex"), "fefe03010200");
  assert.equal(buildFrame(0x05, [0xf0]).toString("hex"), "fefe0405f002f5"); // setLeft -16
  assert.equal(buildFrame(0x05, [0xee]).toString("hex"), "fefe0405ee02f3"); // setLeft -18
});

test("decodes the captured frame to what the fridge showed", async () => {
  const s = await buildSensor();
  assert.equal(read(s, "temperature"), 257.15, "-16 C");
  assert.equal(read(s, "targetTemperature"), 255.15, "-18 C");
  assert.equal(read(s, "state"), "on");
  assert.equal(read(s, "mode"), "eco");
  assert.equal(read(s, "locked"), false);
  assert.equal(read(s, "batterySaver"), "high");
  assert.equal(read(s, "supplyVoltage"), 12.8);
});

test("second compartment is silent unless dualZone is enabled", async () => {
  const single = await buildSensor();
  assert.equal(read(single, "temperature2"), null);
  assert.equal(read(single, "targetTemperature2"), null);
  const dual = await buildSensor({ dualZone: true });
  assert.equal(read(dual, "temperature2"), 273.15, "zeroed bytes read as 0 C");
});

test("Fahrenheit display unit is converted to Kelvin", async () => {
  const s = await buildSensor();
  const f = Buffer.from(PAYLOAD);
  f[0x09] = 1; // unit = F
  f[0x0e] = 32; // 32 F
  assert.equal(read(s, "temperature", f), 273.15);
});

test("short or non-query frames yield no payload to decode", () => {
  assert.equal(queryPayload(Buffer.from("fefe0405000205", "hex")), null); // setLeft echo
  assert.ok(queryPayload(REAL_FRAME));
});

test("identifies fridges by advertised name", async () => {
  const orig = UFrigo.getDeviceProp;
  UFrigo.getDeviceProp = async (device, prop) => device[prop];
  try {
    assert.equal(await UFrigo.identify({ Name: "AK1-00C00000B34B" }), UFrigo);
    assert.equal(await UFrigo.identify({ Name: "A1-1234" }), UFrigo);
    assert.equal(await UFrigo.identify({ Name: "Govee_H5075" }), null);
    assert.equal(await UFrigo.identify({}), null);
  } finally {
    UFrigo.getDeviceProp = orig;
  }
});

test("configured pollFreq is not overridden by the class default", () => {
  // A `pollFreq = 30` class field runs after BTSensor's constructor has
  // applied gattConfig, silently replacing the user's value.
  assert.equal(new UFrigo(null, {}, { pollFreq: 90 }).pollFreq, 90);
  assert.equal(new UFrigo(null, {}, {}).pollFreq, 30);
});
