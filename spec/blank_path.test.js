/**
 * A path left blank in the config means "do not publish this value". The config
 * form must accept it, and nothing may be sent to the empty path.
 * Run with: node --test spec/blank_path.test.js
 */

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const UFrigo = require("../sensor_classes/UFrigo.js");

function makeSensor() {
  const sensor = new UFrigo({}, { currentProperties: { Name: "AK1-00C00000B34B", Address: "4B:B3:00:00:C0:00" } });
  sensor.initSchema();
  return sensor;
}

test("the path pattern accepts blank and valid paths, and still rejects malformed ones", () => {
  const re = new RegExp(makeSensor().getPath("temperature2").pattern);
  for (const ok of ["", "environment.inside.{zone2}.temperature", "sensors.{macAndName}.RSSI"])
    assert.ok(re.test(ok), `should accept "${ok}"`);
  for (const bad of [" ", "a..b", ".a", "a.", "a b", "{zone"])
    assert.ok(!re.test(bad), `should reject "${bad}"`);
});

test("a blank path gets no metadata and no values", () => {
  const sensor = makeSensor();
  const sent = [];
  sensor.name = "freezer";
  sensor.getMacAddress = () => "4B:B3:00:00:C0:00";
  sensor._app = {
    debug: () => {},
    setDefaultMetadata: (path) => sent.push(path),
    handleMessage: (_id, d) => d.updates.forEach((u) => u.values.forEach((v) => sent.push(v.path))),
  };
  const config = { paths: { temperature: "environment.inside.freezer.temperature", temperature2: "" } };
  sensor.createPaths(config, "id");
  sensor.initPaths(config, "id");
  sensor.emit("temperature", 256.15);
  sensor.emit("temperature2", 256.15);
  assert.deepEqual([...new Set(sent)], ["environment.inside.freezer.temperature"]);
});
