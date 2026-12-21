const BTSensor = require("../BTSensor");

/*
 * U-Frigo compressor fridge/freezer (com.ufrigo app).
 *
 * Same BLE protocol as the Alpicool / Brass Monkey family
 * (https://github.com/klightspeed/BrassMonkeyFridgeMonitor). Verified live on an
 * "AK1-00C00000B34B" single-zone unit on 2026-11-28.
 *
 * GATT service 0x1234: write commands to 0x1235, replies arrive on 0x1236.
 * The fridge only answers commands (no unsolicited notifications) and drops
 * the link every minute or two, so the base class' connect/poll/disconnect
 * cycle (initGATTInterval) is used.
 *
 * Frame: FE FE <len> <cmd> <payload...> <csum16 BE>
 *   len  = 1 (cmd) + payload length + 2 (checksum)
 *   csum = sum of every preceding byte
 *
 * Query (0x01) reply payload offsets (path read() functions get the payload):
 *   0x00 locked  0x01 poweredOn  0x02 runMode(0 Max,1 Eco)  0x03 batSaver(0 Low,1 Mid,2 High)
 *   0x04 leftTarget(i8)  0x05 tempMax  0x06 tempMin  0x07 leftRetDiff  0x08 startDelay
 *   0x09 unit(0 C,1 F)  0x0A-0x0D temp corrections  0x0E leftCurrent(i8)
 *   0x0F batPercent  0x10 batVolInt  0x11 batVolDec(x0.1 V)
 *   dual zone: 0x12 rightTarget(i8)  0x1A rightCurrent(i8)
 * Single-zone units also send the 30-byte layout with the right-zone bytes
 * zeroed, so dual zone cannot be detected and is a parameter instead.
 * The reply carries no compressor/fan state (checked live: no byte changes when
 * the compressor stops; only the supply voltage rises).
 */

const SERVICE_UUID = "00001234-0000-1000-8000-00805f9b34fb";
const WRITE_UUID = "00001235-0000-1000-8000-00805f9b34fb";
const NOTIFY_UUID = "00001236-0000-1000-8000-00805f9b34fb";

const CMD_QUERY = 0x01;
const PAYLOAD = 4; // frame offset of the first payload byte
const MIN_QUERY_PAYLOAD = 0x12; // single-zone fields 0x00-0x11
const RESPONSE_TIMEOUT_MS = 10000;

const RUN_MODES = ["max", "eco"];
const BATTERY_SAVER = ["low", "mid", "high"];
const lookup = (names, v) => names[v] ?? `unknown(${v})`;

function buildFrame(cmd, payload = []) {
  const head = [0xfe, 0xfe, payload.length + 3, cmd, ...payload];
  const sum = head.reduce((a, b) => a + b, 0);
  return Buffer.from([...head, (sum >> 8) & 0xff, sum & 0xff]);
}

function checkSum(frame) {
  if (!frame || frame.length < 6) return false;
  let sum = 0;
  for (let i = 0; i < frame.length - 2; i++) sum += frame[i];
  return (sum & 0xffff) === frame.readUInt16BE(frame.length - 2);
}

// Query reply frame -> payload, or null if it is too short to decode
function queryPayload(frame) {
  const payload = frame.subarray(PAYLOAD, frame.length - 2);
  return payload.length >= MIN_QUERY_PAYLOAD ? payload : null;
}

class UFrigo extends BTSensor {
  static Domain = BTSensor.SensorDomains.environmental;
  static Manufacturer = "U-Frigo";
  static Description = "U-Frigo / Alpicool-protocol 12V compressor fridge";

  static async identify(device) {
    const name = await this.getDeviceProp(device, "Name");
    if (name && /^(A1|AK1|AK2|AK3)-/i.test(name)) return this;
    return null;
  }

  static DefaultPollFreq = 30;

  constructor(device, config = {}, gattConfig = {}) {
    super(device, config, gattConfig);
    // Not a class field: that would run after BTSensor's constructor and
    // replace the user's configured pollFreq.
    this.pollFreq ??= UFrigo.DefaultPollFreq;
  }

  getManufacturer() {
    return UFrigo.Manufacturer;
  }

  hasGATT() {
    return true;
  }

  usingGATT() {
    return true;
  }

  // Raw value in the fridge's display unit -> Kelvin
  toKelvin(payload, raw) {
    const celsius = payload[0x09] === 1 ? ((raw - 32) * 5) / 9 : raw;
    return Math.round((celsius + 273.15) * 100) / 100;
  }

  // Signed temperature byte -> K; second-compartment bytes only when dualZone
  temperatureAt(offset, secondZone = false) {
    return (d) =>
      secondZone && !(this.dualZone && d.length > offset) ? null : this.toKelvin(d, d.readInt8(offset));
  }

  initSchema() {
    super.initSchema();
    this.getGATTParams()["useGATT"].default = true;
    this.getGATTParams()["pollFreq"].default = UFrigo.DefaultPollFreq;
    this.getGATTParams()["keepConnected"] = {
      title: "Keep the connection open between polls",
      description: "Fewer connects, but the fridge's phone app may not be able to connect meanwhile",
      type: "boolean",
      default: false,
    };

    this.addDefaultParam("zone").default = "inside.refrigerator";
    this.addParameter("zone2", {
      ...BTSensor.DEFAULTS.params.zone,
      title: "Second compartment zone (dual-zone models only)",
      default: "inside.freezer",
    });
    this.addParameter("dualZone", {
      title: "Dual-zone fridge (publish second compartment)",
      type: "boolean",
      default: false,
    });

    this.addDefaultPath("temperature", "environment.temperature").read = this.temperatureAt(0x0e);

    const zonePath = (tag, unit, title, read, zone = "zone") => {
      this.addMetadatum(tag, unit, title, read).default = `environment.{${zone}}.${tag.replace(/2$/, "")}`;
    };
    zonePath("targetTemperature", "K", "Target temperature", this.temperatureAt(0x04));
    zonePath("state", "", "Power state (on/off)", (d) => (d[0x01] ? "on" : "off"));
    zonePath("mode", "", "Run mode (max/eco)", (d) => lookup(RUN_MODES, d[0x02]));
    zonePath("locked", "", "Control panel locked", (d) => d[0x00] === 1);
    zonePath("batterySaver", "", "Low-voltage cut-off level (low/mid/high)", (d) => lookup(BATTERY_SAVER, d[0x03]));
    zonePath("supplyVoltage", "V", "Supply voltage", (d) => d[0x10] + d[0x11] / 10);
    zonePath("temperature2", "K", "Second compartment temperature", this.temperatureAt(0x1a, true), "zone2");
    zonePath("targetTemperature2", "K", "Second compartment target temperature", this.temperatureAt(0x12, true), "zone2");
  }

  async initGATTConnection(isReconnecting = false) {
    await this.stopGATTNotifications(this.rxChar);
    await super.initGATTConnection(isReconnecting);
    const gattServer = await this.getGATTServer();
    const service = await gattServer.getPrimaryService(SERVICE_UUID);
    this.rxChar = await service.getCharacteristic(NOTIFY_UUID);
    this.txChar = await service.getCharacteristic(WRITE_UUID);
    await this.rxChar.startNotifications();
  }

  // Sends a command and resolves with the first valid reply frame for it.
  // Reassembles frames split across notifications.
  sendCommand(cmd, payload = []) {
    return new Promise((resolve, reject) => {
      if (!this.rxChar || !this.txChar) {
        reject(new Error(`${this.getName()}: GATT characteristics not available`));
        return;
      }
      let pending = Buffer.alloc(0);

      const finish = (err, frame) => {
        clearTimeout(timer);
        this.rxChar?.removeListener("valuechanged", onValue);
        err ? reject(err) : resolve(frame);
      };

      const onValue = (data) => {
        pending = Buffer.concat([pending, data]);
        while (pending.length >= 3) {
          if (pending[0] !== 0xfe || pending[1] !== 0xfe) {
            pending = pending.subarray(1);
            continue;
          }
          const total = pending[2] + 3;
          if (pending.length < total) return;
          const frame = Buffer.from(pending.subarray(0, total));
          pending = pending.subarray(total);
          if (frame[3] === cmd && checkSum(frame)) return finish(null, frame);
          this.debug(`${this.getName()}: ignoring frame ${frame.toString("hex")}`);
        }
      };

      const timer = setTimeout(
        () => finish(new Error(`${this.getName()}: no reply to command 0x${cmd.toString(16)}`)),
        RESPONSE_TIMEOUT_MS
      );

      // Listen before writing so a fast reply is not missed.
      this.rxChar.on("valuechanged", onValue);
      // Plain write-with-response: node-ble's writeValue() defaults to a
      // "reliable" (prepare/execute) write, which the fridge never answers.
      this.txChar.writeValueWithResponse(buildFrame(cmd, payload)).catch((e) => finish(e));
    });
  }

  async emitGATT() {
    const frame = await this.sendCommand(CMD_QUERY);
    this.debug(`${this.getName()}: query reply ${frame.toString("hex")}`);
    const payload = queryPayload(frame);
    if (!payload) throw new Error(`${this.getName()}: query reply too short (${frame.length} bytes)`);
    this.emitValuesFrom(payload);
  }

  async deactivateGATT() {
    await this.stopGATTNotifications(this.rxChar);
    this.rxChar = null;
    this.txChar = null;
    await super.deactivateGATT();
  }
}

module.exports = UFrigo;
module.exports.buildFrame = buildFrame;
module.exports.checkSum = checkSum;
module.exports.queryPayload = queryPayload;
