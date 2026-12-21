/**
 * A sparse advertiser (MJWSD05MMC) whose BlueZ object is dropped after 30 s:
 * its data arrives in ObjectManager.InterfacesAdded, and its 0x48xx objects
 * must be decoded. Frames are real MJWSD05MMC captures, re-encrypted with a
 * dummy key and MAC (the payloads are unchanged).
 * Run with: node --test spec/xiaomi_readded_device.test.js
 */
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Variant } = require("@jellybrick/dbus-next");
const BTSensor = require("../BTSensor");
const XiaomiMiBeacon = require("../sensor_classes/XiaomiMiBeacon.js");

const KEY = "00112233445566778899aabbccddeeff";
const MAC = "A4:C1:38:00:00:01";
const PATH = "/org/bluez/hci0/dev_A4_C1_38_00_00_01";
const UUID = "0000fe95-0000-1000-8000-00805f9b34fb";
const TEMP_FRAME = "4859474cfad1033aeb94746bdf000051e97ee3"; // 0x4801, 24.4 C
const HUMI_FRAME = "5859474cfc01000038c1a48f1047f0df0000e26bf6a2"; // 0x4808, 59 %

function device1(hex) {
  return {
    Address: new Variant("s", MAC),
    RSSI: new Variant("n", -78),
    ServiceData: new Variant("a{sv}", { [UUID]: new Variant("ay", Buffer.from(hex, "hex")) }),
  };
}

function makeSensor() {
  const om = new EventEmitter();
  const bus = { getProxyObject: async (svc, path) => {
    assert.equal(svc, "org.bluez"); assert.equal(path, "/");
    return { getInterface: async () => om };
  } };
  const helper = new EventEmitter();
  helper._prepare = () => {};
  helper.removeListeners = () => helper.removeAllListeners();
  helper.dbus = bus;
  helper.object = PATH;
  const device = new EventEmitter();
  device.helper = helper;
  const sensor = new XiaomiMiBeacon(device, { encryptionKey: KEY });
  sensor.getMacAddress = () => MAC;
  sensor._mac_reversed = Buffer.from(MAC.replaceAll(":", ""), "hex").reverse();
  sensor.currentProperties = {};
  sensor.isActive = () => true;
  sensor.debug = () => {};
  const values = {};
  for (const k of ["temp", "humidity", "batteryStrength"]) sensor.on(k, (v) => (values[k] = v));
  return { sensor, om, helper, values };
}

const tick = () => new Promise((r) => setImmediate(r));

test("decodes 0x4801 temperature and 0x4808 humidity frames", async () => {
  const { sensor, helper, values } = makeSensor();
  sensor.listen();
  helper.emit("PropertiesChanged", device1(TEMP_FRAME));
  helper.emit("PropertiesChanged", device1(HUMI_FRAME));
  assert.equal(Math.round((values.temp - 273.15) * 10) / 10, 24.4);
  assert.equal(Math.round(values.humidity * 100), 59);
});

test("data in InterfacesAdded for the sensor's path is processed", async () => {
  const { sensor, om, values } = makeSensor();
  sensor.listen();
  await tick(); await tick();
  om.emit("InterfacesAdded", "/org/bluez/hci0/dev_11_22_33_44_55_66", { "org.bluez.Device1": device1(HUMI_FRAME) });
  assert.equal(values.humidity, undefined);
  om.emit("InterfacesAdded", PATH, { "org.bluez.Device1": device1(TEMP_FRAME) });
  assert.equal(Math.round((values.temp - 273.15) * 10) / 10, 24.4);
});

test("re-listening and stopping leave no InterfacesAdded listener behind", async () => {
  const { sensor, om } = makeSensor();
  sensor.listen(); await tick(); await tick();
  sensor.listen(); await tick(); await tick();
  assert.equal(om.listenerCount("InterfacesAdded"), 1);
  sensor._stopInterfacesAdded();
  assert.equal(om.listenerCount("InterfacesAdded"), 0);
});
