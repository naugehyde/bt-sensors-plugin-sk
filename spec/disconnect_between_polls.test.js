"use strict";

// Polling that lets go of the battery between readings.
//
// A GATT connection held open all the time keeps the adapter "busy". On a
// Victron GX device that blocks VictronConnect: vesmart-server counts every
// connected Bluetooth device as a phone and stops accepting new ones. With
// these options a battery is connected only while it is read, then released
// until the next poll.

const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");

const BTSensor = require("../BTSensor.js");
const EctiveBMS = require("../sensor_classes/EctiveBMS.js");
const JBDBMS = require("../sensor_classes/JBDBMS.js");

// The first frame in EctiveBMS.js's own testData, as it arrives over FFE4.
const ECTIVE_CHUNKS = [
  "5e 43",
  "34",
  "33 33 30 30 30 30 44 32 46 37 46 46 46 46 34 38",
  "45 38 30 31 30 30 30 45 30 30 34 41",
  "30 30 39 30 30 42 30 30 38 30 30 37 42 34 45 44",
  "30 43 46 30 30 43 46 32 30 43 46 35 30 43 30 30",
  "30 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30",
  "30 30 30 30 30 30 30 30 30 30 30 30 30 30 30 30",
  "30 30 30 30 30 30 30 30 30 30 30 30",
  "30 30 30 43 31 31 00 00 00 00 00 00 00 00",
].map((c) => Buffer.from(c.replaceAll(" ", ""), "hex"));

function fakeCharacteristic() {
  const ch = new EventEmitter();
  ch.notifying = false;
  ch.startNotifications = async () => {
    ch.notifying = true;
  };
  ch.stopNotifications = async () => {
    ch.notifying = false;
  };
  ch.isNotifying = async () => ch.notifying;
  return ch;
}

function sendFrame(ch) {
  for (const chunk of ECTIVE_CHUNKS) ch.emit("valuechanged", chunk);
}

function ectiveSensor(params = {}) {
  const sensor = new EctiveBMS(
    {},
    {
      numberOfCells: 4,
      batteryID: "styrbord1",
      currentProperties: { Name: "1STYRBORD", Address: "FC:45:C3:1C:21:49" },
      ...params,
    }
  );
  sensor.debug = () => {};
  sensor.initSchema();
  sensor.rxChar = fakeCharacteristic();
  return sensor;
}

test("a polled EctiveBMS reads one frame, then stops listening", async () => {
  const sensor = ectiveSensor({ pollFreq: 60 });
  const voltages = [];
  sensor.on("voltage", (v) => voltages.push(v));

  const polled = sensor.emitGATT();
  await new Promise((r) => setImmediate(r));
  sendFrame(sensor.rxChar);
  await polled;

  assert.equal(voltages.length, 1);
  assert.ok(voltages[0] > 10 && voltages[0] < 15, `voltage ${voltages[0]}`);
  assert.equal(sensor.rxChar.notifying, false, "notifications stopped");
  assert.equal(sensor.rxChar.listenerCount("valuechanged"), 0);
});

test("each poll emits once: no listeners pile up between polls", async () => {
  const sensor = ectiveSensor({ pollFreq: 60 });
  const voltages = [];
  sensor.on("voltage", (v) => voltages.push(v));

  for (let i = 0; i < 3; i++) {
    sensor.rxChar = fakeCharacteristic(); // a new connection each poll
    const polled = sensor.emitGATT();
    await new Promise((r) => setImmediate(r));
    sendFrame(sensor.rxChar);
    await polled;
  }

  assert.equal(voltages.length, 3);
});

test("a poll that is cut off mid-frame does not corrupt the next one", async () => {
  const sensor = ectiveSensor({ pollFreq: 60, frameTimeoutMs: 20 });
  const voltages = [];
  sensor.on("voltage", (v) => voltages.push(v));

  const first = sensor.emitGATT();
  await new Promise((r) => setImmediate(r));
  for (const chunk of ECTIVE_CHUNKS.slice(0, 4)) sensor.rxChar.emit("valuechanged", chunk);
  await assert.rejects(first);

  sensor.rxChar = fakeCharacteristic();
  const second = sensor.emitGATT();
  await new Promise((r) => setImmediate(r));
  // the rest of the old frame arrives first, then a whole new one
  for (const chunk of ECTIVE_CHUNKS.slice(4)) sensor.rxChar.emit("valuechanged", chunk);
  sendFrame(sensor.rxChar);
  await second;

  assert.equal(voltages.length, 1);
});

test("a polled EctiveBMS gives up when no frame arrives", async () => {
  const sensor = ectiveSensor({ pollFreq: 60, frameTimeoutMs: 20 });
  await assert.rejects(sensor.emitGATT(), /no data/i);
  assert.equal(sensor.rxChar.notifying, false);
  assert.equal(sensor.rxChar.listenerCount("valuechanged"), 0);
});

test("without pollFreq an EctiveBMS still streams over a held connection", async () => {
  const sensor = ectiveSensor();
  const voltages = [];
  sensor.on("voltage", (v) => voltages.push(v));

  await sensor.initGATTNotifications();
  sendFrame(sensor.rxChar);
  sendFrame(sensor.rxChar);

  assert.equal(voltages.length, 2);
  assert.equal(sensor.rxChar.notifying, true);
});

async function jbdSensor(params = {}) {
  const sensor = new JBDBMS(
    {},
    {
      numberOfCells: 4,
      numberOfTemps: 1,
      batteryID: "babord1",
      currentProperties: { Name: "BABORD 1", Address: "A5:C2:37:68:C2:A4" },
      ...params,
    }
  );
  sensor.debug = () => {};
  await sensor.initSchema();
  const calls = [];
  sensor.initGATTConnection = async () => calls.push("connect");
  sensor.emitGATT = async () => calls.push("read");
  sensor.device = {
    isConnected: async () => calls.at(-1) !== "disconnect",
    disconnect: async () => calls.push("disconnect"),
  };
  return { sensor, calls };
}

test("JBDBMS offers disconnecting between polls, off by default", async () => {
  const { sensor } = await jbdSensor();
  const param = sensor.getGATTParams().disconnectBetweenPolls;
  assert.equal(param.type, "boolean");
  assert.equal(param.default, false);
});

test("JBDBMS with disconnectBetweenPolls connects, reads and lets go every poll", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { sensor, calls } = await jbdSensor({ pollFreq: 60, disconnectBetweenPolls: true });

  await sensor.initGATTInterval();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["connect", "read", "disconnect"]);

  t.mock.timers.tick(60_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(calls, ["connect", "read", "disconnect", "connect", "read", "disconnect"]);

  clearInterval(sensor.intervalID);
});

test("JBDBMS without the option keeps its connection between polls", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { sensor, calls } = await jbdSensor({ pollFreq: 60 });

  await sensor.initGATTInterval();
  t.mock.timers.tick(60_000);
  await new Promise((r) => setImmediate(r));

  assert.ok(!calls.includes("disconnect"), calls.join(","));
  clearInterval(sensor.intervalID);
});

test("stopping the plugin still ends JBDBMS polling", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { sensor, calls } = await jbdSensor({ pollFreq: 60, disconnectBetweenPolls: true });
  await sensor.initGATTInterval();
  await new Promise((r) => setImmediate(r));

  await sensor.deactivateGATT();
  const before = calls.length;
  t.mock.timers.tick(120_000);
  await new Promise((r) => setImmediate(r));

  assert.equal(calls.length, before);
});

// A real basic-info (0x03) reply, from spec/jbdbms_real_frame.test.js, in the
// 20-byte notifications a default ATT MTU splits it into.
const JBD_REPLY = Buffer.from(
  "dd0300220527000043286d600007317900000000" +
    "0000663d0304010ba00000006d6043280000fb3b" +
    "77",
  "hex"
);
const JBD_CHUNKS = [JBD_REPLY.subarray(0, 20), JBD_REPLY.subarray(20, 40), JBD_REPLY.subarray(40)];

// A JBD that loses the reply to some requests, as BALDER's did after each
// reconnect: the request after a lost one is answered at once.
function lossyJbd(sensor, lost) {
  const writes = [];
  sensor.rxChar = fakeCharacteristic();
  sensor.txChar = {
    writeValueWithoutResponse: async (buf) => {
      writes.push(buf[2]);
      if (lost.includes(writes.length)) return;
      setImmediate(() => JBD_CHUNKS.forEach((c) => sensor.rxChar.emit("valuechanged", c)));
    },
  };
  return writes;
}

test("polling JBDBMS asks again soon when a reply is lost", async () => {
  const { sensor } = await jbdSensor({ pollFreq: 60, disconnectBetweenPolls: true });
  sensor.responseTimeoutMs = 20;
  const writes = lossyJbd(sensor, [1]);

  const reply = await sensor.request(0x03);

  assert.deepEqual([...reply], [...JBD_REPLY]);
  assert.deepEqual(writes, [0x03, 0x03]);
});

test("polling JBDBMS gives up after three lost replies", async () => {
  const { sensor } = await jbdSensor({ pollFreq: 60, disconnectBetweenPolls: true });
  sensor.responseTimeoutMs = 20;
  const writes = lossyJbd(sensor, [1, 2, 3]);

  await assert.rejects(sensor.request(0x03), /timed out/);
  assert.equal(writes.length, 3);
});

test("polling JBDBMS waits a few seconds for a reply, not 30", async () => {
  const { sensor } = await jbdSensor({ pollFreq: 60, disconnectBetweenPolls: true });
  const { sensor: held } = await jbdSensor({ pollFreq: 60 });
  assert.ok(sensor.responseTimeoutMs <= 5000, String(sensor.responseTimeoutMs));
  assert.equal(held.responseTimeoutMs, 30000);
});

test("a held JBDBMS connection still asks only once", async () => {
  const { sensor } = await jbdSensor({ pollFreq: 60 });
  sensor.responseTimeoutMs = 20;
  const writes = lossyJbd(sensor, [1]);

  await assert.rejects(sensor.request(0x03), /timed out/);
  assert.equal(writes.length, 1);
});

test("polling JBDBMS skips the test poll when it connects", async () => {
  const sensor = new JBDBMS(
    {},
    {
      numberOfCells: 4,
      numberOfTemps: 1,
      pollFreq: 60,
      disconnectBetweenPolls: true,
      currentProperties: { Name: "BABORD 1", Address: "A5:C2:37:68:C2:A4" },
    }
  );
  sensor.debug = () => {};
  await sensor.initSchema();
  const rx = fakeCharacteristic();
  const writes = [];
  sensor.getGATTServer = async () => ({
    getPrimaryService: async () => ({
      getCharacteristic: async (uuid) =>
        uuid === JBDBMS.NOTIFY_CHAR_UUID
          ? rx
          : { writeValueWithoutResponse: async (b) => writes.push(b[2]) },
    }),
  });
  const connect = BTSensor.prototype.initGATTConnection;
  BTSensor.prototype.initGATTConnection = async () => {};
  try {
    await sensor.initGATTConnection(true);
  } finally {
    BTSensor.prototype.initGATTConnection = connect;
  }
  assert.deepEqual(writes, []);
  assert.equal(rx.notifying, true);
});

test("BTSensor's polling disconnect is told it is between polls", async () => {
  const sensor = new BTSensor({}, { pollFreq: 60 });
  const seen = [];
  sensor.initGATTConnection = async () => {};
  sensor.emitGATT = async () => {};
  sensor.setState = () => {};
  sensor.deactivateGATT = async (opts) => seen.push(opts);
  await sensor.initGATTInterval();
  await new Promise((r) => setImmediate(r));
  clearInterval(sensor.intervalID);
  assert.deepEqual(seen, [{ betweenPolls: true }]);
});
