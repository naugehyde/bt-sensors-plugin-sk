/**
 * A poll that hits a stale GATT proxy is not a missing device, the cached GATT
 * server is dropped on disconnect, and a good poll clears the sensor's error.
 * Run with: node --test spec/gatt_cache_error_clear.test.js
 */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const BTSensor = require("../BTSensor");
const { isMissingObjectError } = BTSensor;

test.beforeEach(() => {
  BTSensor.GATTTimeouts = { disconnect: 20, discovery: 20, resolve: 20 };
  BTSensor.ConnectTimings = { slow: 15000, instant: 100 };
});

test("a vanished characteristic is not a missing device", () => {
  // Seen 2026-12-15 19:58:22 on the U-Frigo after BlueZ recreated its object
  assert.equal(isMissingObjectError(new Error("interface not found in proxy object: org.bluez.GattCharacteristic1")), false);
  assert.equal(isMissingObjectError({ type: "org.freedesktop.DBus.Error.UnknownObject",
    message: "Method \"ReadValue\" with signature \"a{sv}\" on interface \"org.bluez.GattCharacteristic1\" doesn't exist" }), false);
  assert.equal(isMissingObjectError(new Error("Method on /org/bluez/hci0/dev_4B_B3_00_00_C0_00/service000c/char000d doesn't exist")), false);
  // The device itself still counts
  assert.equal(isMissingObjectError(new Error("interface not found in proxy object: org.bluez.Device1")), true);
  assert.equal(isMissingObjectError({ type: "org.freedesktop.DBus.Error.UnknownObject", message: "x" }), true);
});

function makeSensor() {
  const sensor = new BTSensor(null, { useGATT: true }, {});
  const link = { up: false, answers: true };
  sensor.name = "freezer";
  sensor.getMacAddress = () => "4B:B3:00:00:C0:00";
  sensor._app = { debug: () => {}, setPluginError: () => {}, handleMessage: () => {} };
  sensor.device = {
    isConnected: async () => link.up,
    disconnect: async () => { link.up = false; },
    removeAllListeners: () => {},
    helper: { removeListeners: () => {} },
  };
  sensor.initGATTConnection = async () => { link.up = true; };
  sensor.emitGATT = async () => { if (!link.answers) throw new Error("Not connected"); };
  sensor.usingGATT = () => true;
  return { sensor, link };
}

test("disconnect drops the cached GATT server", async () => {
  const { sensor } = makeSensor();
  sensor._gattServer = { services: async () => [], helper: { removeListeners: () => {} } };
  await sensor.deviceDisconnect();
  assert.equal(sensor._gattServer, undefined);
});

test("a good poll after a failed one clears the error", async () => {
  const { sensor, link } = makeSensor();
  const flags = [];
  sensor.on("errorDetected", (e) => flags.push(e));
  await sensor.pollGATT();
  link.answers = false;
  await sensor.pollGATT();
  assert.equal(sensor._error, true);
  link.answers = true;
  await sensor.pollGATT();
  assert.equal(sensor._error, false);
  assert.deepEqual(flags, [true, false]);
  await sensor.pollGATT();
  assert.deepEqual(flags, [true, false], "no repeated clear events while healthy");
});
