"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Inkbird = require("../sensor_classes/Inkbird");

test("sps humidity uses a Signal K ratio, even with a custom name", async () => {
  const sensor = new Inkbird(null, { name: "Cabin" });
  sensor.currentProperties = { Name: "sps", ManufacturerData: {} };
  sensor.initSchema();
  assert.ok(sensor.getPath("humidity"));

  for (const [raw, expected] of [[0, 0], [6530, 0.653], [10000, 1]]) {
    const data = Buffer.alloc(6);
    data.writeUInt16LE(raw);
    sensor.currentProperties.ManufacturerData = { 2200: data };
    await sensor.propertiesChanged({ ManufacturerData: sensor.currentProperties.ManufacturerData });
    assert.equal(sensor.getCurrentValue("humidity"), expected);
  }
});

test("tps does not expose a humidity path", () => {
  const sensor = new Inkbird(null, { name: "sps" });
  sensor.currentProperties = { Name: "tps" };
  sensor.initSchema();
  assert.equal(sensor.getPath("humidity"), undefined);
});
