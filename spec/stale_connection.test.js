/**
 * Tests for the stale BlueZ connection handling of GATT-polled sensors.
 * Run with: node --test spec/stale_connection.test.js
 *
 * BlueZ can keep a device marked Connected after the link is gone. Then
 * Disconnect() never returns, which used to hang the poll loop for good.
 * pollGATT() must time out, keep polling, and raise a notification after
 * STALE_STRIKES consecutive stale polls, clearing it once a poll succeeds.
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const BTSensor = require("../BTSensor");

const never = () => new Promise(() => {});

function missingObjectError(method) {
  // What dbus-next raises when BlueZ has removed the device object.
  const e = new Error(`Method "${method}" with signature "" on interface "org.bluez.Device1" doesn't exist`);
  e.type = "org.freedesktop.DBus.Error.UnknownMethod";
  return e;
}

function makeAdapter() {
  const calls = [];
  return {
    calls,
    _discoveryFilter: { Transport: "auto", DuplicateData: false },
    helper: { callMethod: async (name, ...args) => calls.push([name, ...args]) },
  };
}

function makeSensor({ stuck }) {
  const sensor = new BTSensor(null, { useGATT: true });
  sensor.name = "freezer";
  sensor.getMacAddress = () => "4B:B3:00:00:C0:00";
  const messages = [];
  sensor._app = {
    debug: () => {},
    setPluginError: () => {},
    handleMessage: (_id, delta) => messages.push(delta.updates[0].values[0]),
  };
  sensor.device = {
    disconnect: async () => (stuck.value ? never() : undefined),
    isConnected: async () => stuck.value,
  };
  sensor.initGATTConnection = async () => {};
  sensor.emitGATT = async () => {
    if (stuck.value) throw new Error("write failed: not connected");
  };
  return { sensor, messages };
}

const staleMessages = (messages) =>
  messages.filter((m) => m.path.endsWith(".staleConnection"));

test.beforeEach(() => {
  BTSensor.GATTTimeouts = { disconnect: 20, discovery: 20, resolve: 20 };
  BTSensor.ConnectTimings = { slow: 15000, instant: 100 };
});

test("a hung Disconnect() times out instead of hanging the poll", async () => {
  const { sensor } = makeSensor({ stuck: { value: true } });
  sensor._gattPolls = 0;

  await sensor.pollGATT(); // resolves: before the fix it never did

  assert.equal(sensor._gattPollRunning, false);
  assert.equal(sensor._staleStrikes, 1);
});

test("notifies after consecutive stale polls, then clears on recovery", async () => {
  const stuck = { value: true };
  const { sensor, messages } = makeSensor({ stuck });
  sensor._gattPolls = 0;

  await sensor.pollGATT();
  assert.equal(staleMessages(messages).length, 0, "one stale poll is not enough");

  await sensor.pollGATT();
  const raised = staleMessages(messages);
  assert.equal(raised.length, 1);
  assert.equal(raised[0].path, "notifications.sensors.freezer_4B_B3_00_00_C0_00.staleConnection");
  assert.equal(raised[0].value.state, "alarm");
  assert.equal(sensor.isError(), true);

  await sensor.pollGATT();
  assert.equal(staleMessages(messages).length, 1, "notifies once, not every poll");

  stuck.value = false; // e.g. the user power-cycled the adapter
  await sensor.pollGATT();
  const cleared = staleMessages(messages);
  assert.equal(cleared.length, 2);
  assert.equal(cleared[1].value.state, "normal");
  assert.equal(sensor.isError(), false);
  assert.equal(sensor._staleStrikes, 0);
});

test("a single failed poll that recovers does not notify", async () => {
  const stuck = { value: true };
  const { sensor, messages } = makeSensor({ stuck });
  sensor._gattPolls = 0;

  await sensor.pollGATT();
  stuck.value = false;
  await sensor.pollGATT();
  stuck.value = true;
  await sensor.pollGATT();

  assert.equal(staleMessages(messages).length, 0);
  assert.equal(sensor._staleStrikes, 1);
});

test("Connected at the start of a failing poll counts, except on the first poll", async () => {
  // Disconnect() returns here, so only the Connected check can flag the link.
  const { sensor } = makeSensor({ stuck: { value: false } });
  sensor.device.isConnected = async () => true;
  sensor.emitGATT = async () => {
    throw new Error("write failed: not connected");
  };
  sensor._gattPolls = 0;

  // activateGATT() connects right before the first poll, so Connected=true is expected there.
  await sensor.pollGATT();
  assert.equal(sensor._staleStrikes ?? 0, 0);

  await sensor.pollGATT();
  assert.equal(sensor._staleStrikes, 1, "on later polls it is a stale link");
});

test("Connected at the start of a poll that then succeeds is not counted", async () => {
  const { sensor } = makeSensor({ stuck: { value: false } });
  sensor.device.isConnected = async () => true;
  sensor._gattPolls = 1;

  await sensor.pollGATT();
  assert.equal(sensor._staleStrikes, 0, "the link answered, so it is real");
});

test("an overlapping poll is skipped while one is still running", async () => {
  const { sensor } = makeSensor({ stuck: { value: false } });
  let started = 0;
  let release;
  sensor.initGATTConnection = async () => {
    started++;
    await new Promise((r) => (release = r));
  };
  sensor._gattPolls = 0;

  const first = sensor.pollGATT();
  while (!release) await new Promise((r) => setImmediate(r)); // first poll is now connecting
  await sensor.pollGATT();
  assert.equal(started, 1);

  release();
  await first;
  assert.equal(sensor._gattPollRunning, false);
});

test("a removed device object restarts discovery with the plugin's filter", async () => {
  const { sensor, messages } = makeSensor({ stuck: { value: false } });
  const adapter = makeAdapter();
  sensor._adapter = adapter;
  sensor.device.isConnected = async () => {
    throw missingObjectError("Get");
  };
  let connects = 0;
  sensor.initGATTConnection = async () => connects++;
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.equal(connects, 0, "no point connecting to an object that is gone");
  assert.deepEqual(adapter.calls.map((c) => c[0]), ["StopDiscovery", "SetDiscoveryFilter", "StartDiscovery"]);
  assert.deepEqual(adapter.calls[1][1], adapter._discoveryFilter);
  assert.equal(sensor._staleStrikes, 1);

  await sensor.pollGATT();
  assert.equal(staleMessages(messages).length, 1, "notifies on the second stale poll");
});

test("a connect that fails because the object vanished also restarts discovery", async () => {
  const { sensor } = makeSensor({ stuck: { value: false } });
  const adapter = makeAdapter();
  sensor._adapter = adapter;
  sensor.initGATTConnection = async () => {
    throw new Error(`(freezer) Unable to connect to Bluetooth device after 5 attempts: ${missingObjectError("Connect").message}`);
  };
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.ok(adapter.calls.some((c) => c[0] === "StartDiscovery"));
  assert.equal(sensor._staleStrikes, 1);
});

test("an ordinary failed poll does not touch discovery", async () => {
  const { sensor } = makeSensor({ stuck: { value: false } });
  const adapter = makeAdapter();
  sensor._adapter = adapter;
  sensor.emitGATT = async () => {
    throw new Error("no reply to command 0x1");
  };
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.equal(adapter.calls.length, 0);
  assert.equal(sensor._staleStrikes ?? 0, 0);
});

test("discovery is restarted at most once per interval for a missing object", async () => {
  const { sensor } = makeSensor({ stuck: { value: false } });
  const adapter = makeAdapter();
  sensor._adapter = adapter;
  sensor.device.isConnected = async () => {
    throw missingObjectError("Get");
  };
  sensor._gattPolls = 1;

  await sensor.pollGATT();
  await sensor.pollGATT(); // e.g. the fridge is switched off: object stays gone
  await sensor.pollGATT();

  assert.equal(adapter.calls.filter((c) => c[0] === "StartDiscovery").length, 1);
  assert.equal(sensor._staleStrikes, 3, "still counted, so the user is told");
});

function makeConnectSensor({ pollFreq, failure }) {
  const sensor = new BTSensor(null, { useGATT: true });
  sensor.name = "freezer";
  sensor.getMacAddress = () => "4B:B3:00:00:C0:00";
  sensor._app = { debug: () => {}, setPluginError: () => {}, handleMessage: () => {} };
  sensor.pollFreq = pollFreq;
  let attempts = 0;
  sensor.deviceConnect = async () => {
    attempts++;
    if (attempts === 1) throw failure();
  };
  return { sensor, attempts: () => attempts };
}

test("a polled sensor does not retry a timed-out Connect within the poll", async () => {
  const { sensor, attempts } = makeConnectSensor({
    pollFreq: 30,
    failure: () => new BTSensor.TimeoutError("Connect timed out. Unable to connect after 30000ms."),
  });

  await assert.rejects(sensor.connectDevice(true, 5, 0), BTSensor.TimeoutError);
  assert.equal(attempts(), 1, "the retry is what turned a hung Connect into a stale link");
});

test("a polled sensor still retries other Connect failures", async () => {
  const { sensor, attempts } = makeConnectSensor({
    pollFreq: 30,
    failure: () => new Error("le-connection-abort-by-local"),
  });

  await sensor.connectDevice(true, 5, 0);
  assert.equal(attempts(), 2);
});

test("a notification sensor keeps retrying a timed-out Connect", async () => {
  const { sensor, attempts } = makeConnectSensor({
    pollFreq: undefined,
    failure: () => new BTSensor.TimeoutError("Connect timed out."),
  });

  await sensor.connectDevice(true, 5, 0);
  assert.equal(attempts(), 2);
});

test("a polled sensor does not retry a Connect that failed late (long abort)", async () => {
  BTSensor.ConnectTimings = { slow: 20, instant: 100 };
  const { sensor, attempts } = makeConnectSensor({ pollFreq: 30, failure: () => new Error("le-connection-abort-by-local") });
  const connect = sensor.deviceConnect;
  sensor.deviceConnect = async () => {
    await new Promise((r) => setTimeout(r, 30));
    return connect();
  };

  await assert.rejects(sensor.connectDevice(true, 5, 0), /le-connection-abort-by-local/);
  assert.equal(attempts(), 1);
});

function makeInstantSensor({ connectMs, emitFails }) {
  const { sensor, messages } = makeSensor({ stuck: { value: false } });
  sensor.initGATTConnection = async () => {
    sensor._lastConnectCallMs = connectMs;
  };
  sensor.emitGATT = async () => {
    if (emitFails) throw new Error("Not connected");
  };
  return { sensor, messages };
}

test("an instant Connect without a link notifies at once", async () => {
  const { sensor, messages } = makeInstantSensor({ connectMs: 3, emitFails: true });
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  const stale = staleMessages(messages);
  assert.equal(stale.length, 1, "one poll is conclusive");
  assert.equal(stale[0].value.state, "alarm");
  assert.match(stale[0].value.message, /returned in 3ms/);
});

test("an instant Connect is not judged on the first poll", async () => {
  const { sensor, messages } = makeInstantSensor({ connectMs: 3, emitFails: true });
  sensor._gattPolls = 0;

  await sensor.pollGATT();

  assert.equal(staleMessages(messages).length, 0);
  assert.equal(sensor._staleStrikes ?? 0, 0);
});

test("an instant Connect that still reads the device is fine", async () => {
  const { sensor, messages } = makeInstantSensor({ connectMs: 3, emitFails: false });
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.equal(staleMessages(messages).length, 0);
});

test("a slow Connect followed by a failed read is not conclusive", async () => {
  const { sensor, messages } = makeInstantSensor({ connectMs: 4000, emitFails: true });
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.equal(staleMessages(messages).length, 0);
});

test("node-ble's 'interface not found in proxy object' counts as a removed device object", async () => {
  // Seen live 2026-12-11 13:04: node-ble's cached proxy lost Device1 and said
  // so in its own words, which the discovery restart did not recognise.
  const { sensor } = makeSensor({ stuck: { value: false } });
  const adapter = makeAdapter();
  sensor._adapter = adapter;
  sensor.device.isConnected = async () => {
    throw new Error("interface not found in proxy object: org.bluez.Device1");
  };
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.ok(adapter.calls.some((c) => c[0] === "StartDiscovery"));
  assert.equal(sensor._staleStrikes, 1);
});

test("a hung Connect followed by a hung Disconnect notifies at once", async () => {
  const { sensor, messages } = makeSensor({ stuck: { value: true } });
  sensor.device.isConnected = async () => false;
  sensor.initGATTConnection = async () => {
    sensor._slowConnectFailed = true; // set by connectDevice() on a >=15 s failure
    throw new Error("le-connection-abort-by-local");
  };
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  const stale = staleMessages(messages);
  assert.equal(stale.length, 1);
  assert.match(stale[0].value.message, /Connect hung, then Disconnect never returned/);
});

test("a hung Connect whose Disconnect returns is not conclusive", async () => {
  const { sensor, messages } = makeSensor({ stuck: { value: false } });
  sensor.initGATTConnection = async () => {
    sensor._slowConnectFailed = true;
    throw new Error("le-connection-abort-by-local");
  };
  sensor._gattPolls = 1;

  await sensor.pollGATT();

  assert.equal(staleMessages(messages).length, 0);
});

test("connectDevice marks a slow failure for pollGATT", async () => {
  BTSensor.ConnectTimings = { slow: 20, instant: 100 };
  const { sensor } = makeConnectSensor({ pollFreq: 30, failure: () => new Error("le-connection-abort-by-local") });
  const connect = sensor.deviceConnect;
  sensor.deviceConnect = async () => {
    await new Promise((r) => setTimeout(r, 30));
    return connect();
  };

  await assert.rejects(sensor.connectDevice(true, 5, 0));
  assert.equal(sensor._slowConnectFailed, true);
});
