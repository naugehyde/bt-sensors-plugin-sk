/**
 * Tests for keepConnected: a GATT-polled sensor that leaves its link open
 * between polls instead of connecting and disconnecting each time.
 * Run with: node --test spec/keep_connected.test.js
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const BTSensor = require("../BTSensor");
const UFrigo = require("../sensor_classes/UFrigo.js");

const never = () => new Promise(() => {});

// A fake link: `up` is what BlueZ reports, `answers` whether the device replies.
function makeSensor(gattConfig = { keepConnected: true }) {
  const sensor = new BTSensor(null, { useGATT: true }, gattConfig);
  const link = { up: false, answers: true, connects: 0, disconnects: 0, reads: 0, hangDisconnect: false };
  const messages = [];
  sensor.name = "freezer";
  sensor.getMacAddress = () => "4B:B3:00:00:C0:00";
  sensor._app = {
    debug: () => {},
    setPluginError: () => {},
    handleMessage: (_id, delta) => messages.push(delta.updates[0].values[0]),
  };
  sensor.device = {
    isConnected: async () => link.up,
    disconnect: async () => {
      link.disconnects++;
      if (link.hangDisconnect) return never();
      link.up = false;
    },
    removeAllListeners: () => {},
    helper: { removeListeners: () => {} },
  };
  sensor.initGATTConnection = async () => {
    link.connects++;
    link.up = true;
  };
  sensor.emitGATT = async () => {
    link.reads++;
    if (!link.up || !link.answers) throw new Error("no reply");
  };
  sensor.usingGATT = () => true;
  sensor._gattPolls = 0;
  return { sensor, link, messages };
}

test.beforeEach(() => {
  BTSensor.GATTTimeouts = { disconnect: 20, discovery: 20, resolve: 20 };
  BTSensor.ConnectTimings = { slow: 15000, instant: 100 };
});

test("without keepConnected every poll still connects and disconnects", async () => {
  const { sensor, link } = makeSensor({});
  await sensor.pollGATT();
  await sensor.pollGATT();
  assert.deepEqual([link.connects, link.disconnects, link.reads], [2, 2, 2]);
});

test("keepConnected reads every poll over one connection", async () => {
  const { sensor, link } = makeSensor();
  for (let i = 0; i < 4; i++) await sensor.pollGATT();
  assert.deepEqual([link.connects, link.disconnects, link.reads], [1, 0, 4]);
  assert.equal(sensor._staleStrikes, 0, "an open link is not a stale one");
});

test("the first poll uses the connection activateGATT() made", async () => {
  const { sensor, link } = makeSensor();
  sensor.pollFreq = 3600;
  await sensor.activateGATT();
  while (sensor._gattPollRunning) await new Promise((r) => setImmediate(r));
  clearInterval(sensor.intervalID);
  assert.deepEqual([link.connects, link.reads], [1, 1]);
});

test("a dropped link is cleaned up and reconnected in the same poll", async () => {
  const { sensor, link } = makeSensor();
  await sensor.pollGATT();
  link.up = false;
  await sensor.pollGATT();
  assert.deepEqual([link.connects, link.disconnects, link.reads], [2, 1, 2]);
  assert.equal(sensor._staleStrikes, 0);
});

test("a link that stops answering is closed and reconnected at the next poll", async () => {
  const { sensor, link } = makeSensor();
  await sensor.pollGATT();
  link.answers = false;
  await sensor.pollGATT();
  assert.deepEqual([link.connects, link.disconnects], [1, 1]);
  assert.equal(sensor._staleStrikes ?? 0, 0, "Disconnect worked, so no stale symptom");
  link.answers = true;
  await sensor.pollGATT();
  assert.deepEqual([link.connects, link.reads], [2, 3]);
});

test("an orphaned link still raises the stale notification", async () => {
  const { sensor, link, messages } = makeSensor();
  await sensor.pollGATT();
  link.answers = false;
  link.hangDisconnect = true; // BlueZ keeps saying Connected
  await sensor.pollGATT();
  assert.equal(messages.length, 0);
  await sensor.pollGATT();
  assert.equal(messages.length, 1);
  assert.equal(messages[0].value.state, "alarm");
});

test("stopListening() closes the kept link", async () => {
  const { sensor, link } = makeSensor();
  await sensor.pollGATT();
  await sensor.stopListening();
  assert.equal(link.up, false);
});

test("a poll that finishes after stopListening() does not leave the link open", async () => {
  const { sensor, link } = makeSensor();
  let finishConnect;
  sensor.initGATTConnection = () =>
    new Promise((resolve) => {
      finishConnect = () => {
        link.up = true;
        resolve();
      };
    });
  const poll = sensor.pollGATT();
  while (!finishConnect) await new Promise((r) => setImmediate(r));
  await sensor.stopListening();
  finishConnect();
  await poll;
  assert.equal(link.up, false);
});

test("UFrigo offers keepConnected, off by default", () => {
  const sensor = new UFrigo({}, { currentProperties: { Name: "AK1-00C00000B34B", Address: "4B:B3:00:00:C0:00" } });
  sensor.initSchema();
  assert.equal(sensor.getGATTParams().keepConnected.type, "boolean");
  assert.equal(sensor.getGATTParams().keepConnected.default, false);
});

// 2026-12-16 15:32: the Connect made while activating hung after an SK restart,
// activate() threw and the plugin never tried the freezer again.
test("a polled sensor whose first Connect fails keeps polling", async () => {
  for (const gattConfig of [{}, { keepConnected: true }]) {
    const { sensor, link } = makeSensor(gattConfig);
    sensor.pollFreq = 0.01;
    sensor.initGATTConnection = async () => {
      link.connects++;
      if (link.connects === 1) throw new Error("Connect timed out");
      link.up = true;
    };
    await sensor.activateGATT(); // must not throw
    assert.equal(link.disconnects, 1, "the half-done Connect is cancelled");
    while (link.reads === 0) await new Promise((r) => setTimeout(r, 5));
    await sensor.stopListening();
    assert.equal(link.connects, 2);
    assert.equal(sensor._keptLinkSince, undefined);
  }
});

test("a notification sensor still fails activation when Connect fails", async () => {
  const { sensor } = makeSensor({});
  sensor.pollFreq = undefined;
  sensor.initGATTConnection = async () => {
    throw new Error("Connect timed out");
  };
  await assert.rejects(sensor.activateGATT(), /Connect timed out/);
});
