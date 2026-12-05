"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const EcoWorthyBW02 = require("../../sensor_classes/EcoWorthyBW02");

function makeFrame(command) {
  const isMain = command === 0xa1;
  const frame = Buffer.alloc(isMain ? 82 : 100);
  frame.set([0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc, command]);

  const writeMessageUInt16 = (offset, value, signed = false) => {
    const writer = signed ? "writeInt16BE" : "writeUInt16BE";
    frame[writer](value, offset - 2);
  };

  if (isMain) {
    writeMessageUInt16(16, 58);
    writeMessageUInt16(18, 99);
    writeMessageUInt16(20, 1319);
    writeMessageUInt16(22, -25, true);
    writeMessageUInt16(26, 31400);
  } else {
    writeMessageUInt16(14, 4);
    [3310, 3300, 3320, 3315].forEach((value, index) => {
      writeMessageUInt16(16 + index * 2, value);
    });
    writeMessageUInt16(80, 4);
    [-10, 20, 25, 30].forEach((value, index) => {
      writeMessageUInt16(82 + index * 2, value, true);
    });
  }

  frame.writeUInt16LE(
    EcoWorthyBW02.crc16Modbus(frame.subarray(0, -2)),
    frame.length - 2
  );
  return frame;
}

test("parses CRC-checked A1 telemetry with the six-byte session prefix", () => {
  const parsed = EcoWorthyBW02.parseFrame(makeFrame(0xa1));

  assert.equal(parsed.command, 0xa1);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.data.readUInt16BE(16), 58);
  assert.equal(parsed.data.readUInt16BE(18), 99);
  assert.equal(parsed.data.readUInt16BE(20), 1319);
  assert.equal(parsed.data.readInt16BE(22) / 10, -2.5);
  assert.equal(parsed.data.readUInt16BE(26), 31400);
});

test("parses CRC-checked A2 cells and rejects a corrupted frame", () => {
  const frame = makeFrame(0xa2);
  const parsed = EcoWorthyBW02.parseFrame(frame);
  assert.equal(parsed.command, 0xa2);
  assert.equal(parsed.data[15], 4);
  assert.equal(parsed.data.readUInt16BE(16), 3310);
  assert.equal(parsed.data[81], 4);
  assert.equal(parsed.data.readInt16BE(82), -10);

  frame[20] ^= 0xff;
  assert.equal(EcoWorthyBW02.parseFrame(frame), null);
});

test("keeps supporting the older unprefixed frame format", () => {
  const frame = Buffer.alloc(54);
  frame[0] = 0xa1;

  const parsed = EcoWorthyBW02.parseFrame(frame);
  assert.equal(parsed.command, 0xa1);
  assert.equal(parsed.version, 1);
  assert.deepEqual(parsed.data, frame);
});

test("subscribes before sending the two ECO-WORTHY init requests", async () => {
  const rxChar = new EventEmitter();
  rxChar.startNotifications = async () => {
    rxChar.started = true;
  };
  const writes = [];
  const txChar = {
    writeValueWithResponse: async (value) => writes.push(Buffer.from(value)),
    writeValueWithoutResponse: async () => assert.fail("unexpected fallback")
  };
  const sensor = new EcoWorthyBW02(null);
  sensor.rxChar = rxChar;
  sensor.txChar = txChar;
  sensor.getName = () => "test battery";
  sensor.debug = () => {};
  sensor.numberOfCells = 4;
  sensor.numberOfTemps = 4;
  const emitted = [];
  sensor.emitData = (tag, data) => {
    if (tag === "current") {
      emitted.push([tag, data.readInt16BE(22) / (data.ecoWorthyVersion === 2 ? 10 : 100)]);
    } else {
      emitted.push([tag]);
    }
  };

  await sensor.initGATTNotifications();

  assert.equal(rxChar.started, true);
  assert.deepEqual(writes, EcoWorthyBW02.INIT_COMMANDS);

  rxChar.emit("valuechanged", makeFrame(0xa1));
  rxChar.emit("valuechanged", makeFrame(0xa2));
  assert.ok(emitted.some(([tag, value]) => tag === "current" && value === -2.5));
  assert.ok(emitted.some(([tag]) => tag === "cell3Voltage"));
  assert.ok(emitted.some(([tag]) => tag === "temp3"));
});
