const BTSensor = require("../BTSensor");

function sumByteArray(byteArray) {
  let sum = 0;
  for (let i = 0; i < byteArray.length; i++) {
    sum += byteArray[i];
  }
  return sum;
}

function checkSum(buffer) {
  if (buffer.length < 5) {
    console.log(
      `Can't checksum ${buffer}. Invalid buffer. Buffer must be at least 5 bytes long.`
    );
    return false;
  }
  const checksum = buffer.readUInt16BE(buffer.length - 3);
  let sum = sumByteArray(
    Uint8Array.prototype.slice.call(buffer, 2, buffer.length - 3)
  );
  if (0xffff - sum + 1 == checksum) return true;
  sum = sumByteArray(
    Uint8Array.prototype.slice.call(buffer, 2, buffer.length - 2)
  );
  return 0xffff - sum + 1 == checksum;
}

class JBDBMS extends BTSensor {
  static Domain = BTSensor.SensorDomains.electrical;

  static TX_RX_SERVICE = "0000ff00-0000-1000-8000-00805f9b34fb";
  static NOTIFY_CHAR_UUID = "0000ff01-0000-1000-8000-00805f9b34fb";
  static WRITE_CHAR_UUID = "0000ff02-0000-1000-8000-00805f9b34fb";

  static identify(device) {
    return null;
  }
  static ImageFile = "JBDBMS.webp";

  static RESPONSE_TIMEOUT_MS = 30000;
  // Between polls a lost reply is common right after connecting, and the next
  // request is answered at once: wait briefly, then ask again.
  static POLL_RESPONSE_TIMEOUT_MS = 3000;
  static POLL_REQUEST_TRIES = 3;

  get responseTimeoutMs() {
    return (
      this._responseTimeoutMs ??
      (this.disconnectBetweenPolls
        ? this.constructor.POLL_RESPONSE_TIMEOUT_MS
        : this.constructor.RESPONSE_TIMEOUT_MS)
    );
  }
  set responseTimeoutMs(ms) {
    this._responseTimeoutMs = ms;
  }

  async request(command) {
    const tries = this.disconnectBetweenPolls ? this.constructor.POLL_REQUEST_TRIES : 1;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.getBuffer(command);
      } catch (e) {
        if (attempt >= tries || !/timed out/.test(e?.message)) throw e;
        this.debug(`${this.getName()}::request(0x${command.toString(16)}) no reply, asking again`);
      }
    }
  }

  jbdCommand(command) {
    return [0xdd, 0xa5, command, 0x00, 0xff, 0xff - (command - 1), 0x77];
  }

  async sendReadFunctionRequest(command) {
    this.debug(`${this.getName()}::sendReadFunctionRequest sending ${command}`);
    return await this.txChar.writeValueWithoutResponse(
      Buffer.from(this.jbdCommand(command))
    );
  }

  async initSchema() {
    this.debug(`${this.getName()}::initSchema`);

    super.initSchema();
    this.addDefaultParam("batteryID");
    this.addGATTParameter("disconnectBetweenPolls", {
      title: "Disconnect between polls",
      description:
        "Connect only to read, then disconnect until the next poll. Frees the Bluetooth adapter between readings, e.g. so VictronConnect can reach a Victron GX device. Needs a polling frequency.",
      type: "boolean",
      default: false,
    });

    this.addDefaultPath("voltage", "electrical.batteries.voltage").read = (
      buffer
    ) => {
      return buffer.readUInt16BE(4) / 100;
    };

    this.addDefaultPath("current", "electrical.batteries.current").read = (
      buffer
    ) => {
      return buffer.readInt16BE(6) / 100;
    };

    this.addMetadatum(
      "remainingCapacity",
      "J",
      "remaining battery energy",
      (buffer) => {
        const voltage = buffer.readUInt16BE(4) / 100;    // V
        const remainingAh = buffer.readUInt16BE(8) / 100; // Ah
        return remainingAh * voltage * 3600;              // J
      }
    ).default = "electrical.batteries.capacity.remaining";

    this.addMetadatum(
      "capacity",
      "J",
      "battery energy capacity",
      (buffer) => {
        const voltage = buffer.readUInt16BE(4) / 100;    // V
        const capacityAh = buffer.readUInt16BE(10) / 100; // Ah
        return capacityAh * voltage * 3600;              // J
      }
    ).default = "electrical.batteries.capacity.actual";

    // JBD has no native time-to-go field; derive it from remaining charge
    // and discharge current. Only meaningful while discharging.
    this.addDefaultPath(
      "timeRemaining",
      "electrical.batteries.capacity.timeRemaining"
    ).read = (buffer) => {
      const current = buffer.readInt16BE(6) / 100;      // A, -ve = discharging
      const remainingAh = buffer.readUInt16BE(8) / 100; // Ah
      if (current >= 0) return null;
      return (remainingAh / -current) * 3600;           // s
    };

    this.addDefaultPath("cycles", "electrical.batteries.cycles").read = (
      buffer
    ) => {
      return buffer.readUInt16BE(12);
    };

    this.addMetadatum("protectionStatus", "", "Protection Status", (buffer) => {
      const word = buffer.readUInt16BE(20);
      const status = {
        singleCellOvervolt:       (word & 0x0001) !== 0,
        singleCellUndervolt:      (word & 0x0002) !== 0,
        packOvervolt:             (word & 0x0004) !== 0,
        packUndervolt:            (word & 0x0008) !== 0,
        chargeOvertemp:           (word & 0x0010) !== 0,
        chargeUndertemp:          (word & 0x0020) !== 0,
        dischargeOvertemp:        (word & 0x0040) !== 0,
        dischargeUndertemp:       (word & 0x0080) !== 0,
        chargeOvercurrent:        (word & 0x0100) !== 0,
        dischargeOvercurrent:     (word & 0x0200) !== 0,
        shortCircut:              (word & 0x0400) !== 0,
        frontEndDetectionICError: (word & 0x0800) !== 0,
        softwareLockMOS:          (word & 0x1000) !== 0,
      };
      const path = this.notificationPathFor("protectionStatus");
      if (path) {
        if (word === 0) {
          this.emitNotification(path, null);
        } else {
          const active = Object.entries(status)
            .filter(([, v]) => v)
            .map(([k]) => k)
            .join(", ");
          this.emitNotification(path, "alert", active || `protectionStatus=0x${word.toString(16)}`);
        }
      }
      return status;
    }).default = "electrical.batteries.{batteryID}.protectionStatus";

    this.addDefaultPath(
      "SOC",
      "electrical.batteries.capacity.stateOfCharge"
    ).read = (buffer) => {
      return buffer.readUInt8(23) / 100;
    };

    this.addMetadatum("FET", "", "FET On/Off Status", (buffer) => {
      return buffer.readUInt8(24) != 0;
    }).default = "electrical.batteries.{batteryID}.FETStatus";

    this.addMetadatum("FETCharging", "", "FET Status Charging", (buffer) => {
      return (buffer.readUInt8(24) & 0x1) != 0;
    }).default = "electrical.batteries.{batteryID}.FETStatus.charging";

    this.addMetadatum(
      "FETDischarging",
      "",
      "FET Status Discharging",
      (buffer) => {
        return (buffer.readUInt8(24) & 0x2) != 0;
      }
    ).default = "electrical.batteries.{batteryID}.FETStatus.discharging";

    if (this.numberOfCells == undefined || this.numberOfTemps == undefined) {
      try {
        this.debug(
          `${this.getName()}::initSchema Getting number of cells and temps...`
        );
        // NOTE gatt conn initiated here, in init
        await this.initGATTConnection();
        const cellsAndTemps = await this.getNumberOfCellsAndTemps();
        this.numberOfCells = cellsAndTemps.cells;
        this.numberOfTemps = cellsAndTemps.temps;
      } catch (e) {
        console.error(e);
        this.numberOfCells = 4;
        this.numberOfTemps = 2;
      }
    }

    for (let i = 0; i < this.numberOfTemps; i++) {
      this.addMetadatum(
        `temp${i}`,
        "K",
        `Temperature${i + 1} reading`,
        (buffer) => {
          // Believe the frame's own sensor count over the configured one.
          // When the startup probe fails, the fallback above assumes two
          // sensors; a pack that reports one would otherwise publish the
          // zeroed bytes that follow as 0 K -- roughly -273 C -- and it
          // looks like a real reading downstream.
          const declared = buffer.length > 26 ? buffer.readUInt8(26) : 0;
          if (i >= declared) return null;
          if (buffer.length < 27 + i * 2 + 2) return null;
          return buffer.readUInt16BE(27 + i * 2) / 10;
        }
      ).default =
        i === 0
          ? // The pack's primary sensor goes on the standard SignalK battery
            // temperature path, the one consumers actually read, matching
            // EctiveBMS and HumsienkBMS. Any additional sensors follow
            // WattCycleBMS's multi-sensor naming.
            "electrical.batteries.{batteryID}.temperature"
          : `electrical.batteries.{batteryID}.Temperature${i + 1}`;
    }

    for (let i = 0; i < this.numberOfCells; i++) {
      this.addMetadatum(
        `cell${i}Voltage`,
        "V",
        `Cell ${i + 1} voltage`,
        (buffer) => {
          return buffer.readUInt16BE(4 + i * 2) / 1000;
        }
      ).default = `electrical.batteries.{batteryID}.cell${i}.voltage`;
      this.addMetadatum(
        `cell${i}Balance`,
        "",
        `Cell ${i + 1} balance`
      ).default = `electrical.batteries.{batteryID}.cell${i}.balance`;
    }
  }

  hasGATT() {
    return true;
  }

  usingGATT() {
    return true;
  }
  // FIXME not really needed:
  async initGATTNotifications() {
    this.debug(`${this.getName()}::initGATTNotifications`);
  }

  async emitGATT() {
    this.debug(`${this.getName()}::emitGATT`);
    try {
      await this.getAndEmitBatteryInfo();
    } catch (e) {
      console.error(e);
      this.debug(
        `${this.getName()}::emitGATT Failed to emit battery info for ${this.getName()}: ${e}`
      );
    }
    // setTimeout(async () => {
    try {
      await this.getAndEmitCellVoltages();
    } catch (e) {
      console.error(e);
      this.debug(
        `${this.getName()}::emitGATT Failed to emit Cell Voltages for ${this.getName()}: ${e}`
      );
    }
    // }, 10000);
  }

  async getNumberOfCellsAndTemps() {
    const b = await this.getBuffer(0x3);
    return { cells: b[25], temps: b[26] };
  }

  getBuffer(command) {
    return new Promise(async (resolve, reject) => {
      if (!this.rxChar) {
        reject(new Error(`${this.getName()}::getBuffer(0x${command.toString(16)}) rxChar not available`));
        return;
      }
      let result = Buffer.alloc(256);
      let offset = 0;
      let datasize = -1;
      let settled = false;
      let lastBufferHex = null;

      const cleanup = () => {
        if (this.rxChar) this.rxChar.removeListener("valuechanged", valChanged);
        clearTimeout(timer);
      };

      const timeoutMs = this.responseTimeoutMs;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new Error(
            `Response timed out (+${timeoutMs / 1000}s) from JBDBMS device ${this.getName()}. `
          )
        );
      }, timeoutMs);

      const valChanged = async (buffer) => {
        if (settled) return;

        // Deduplicate: BlueZ may send duplicate PropertiesChanged signals
        const hex = buffer.toString('hex');
        if (hex === lastBufferHex) return;
        lastBufferHex = hex;

        if (offset == 0) {
          //first packet - skip stale/mismatched notifications instead of failing
          if (buffer[0] !== 0xdd || buffer.length < 5 || buffer[1] !== command) {
            return;
          }
          else datasize = buffer[3];
        }
        buffer.copy(result, offset);
        if (
          buffer[buffer.length - 1] == 0x77 &&
          offset + buffer.length - 7 == datasize
        ) {
          result = Uint8Array.prototype.slice.call(
            result,
            0,
            offset + buffer.length
          );
          settled = true;
          cleanup();
          if (!checkSum(result)) {
            reject(`Invalid checksum from ${this.getName()}, not processing.`);
            return;
          }

          resolve(result);
          return;
        }
        offset += buffer.length;
      };

      // Register listener BEFORE sending command to avoid missing fast responses
      this.rxChar.on("valuechanged", valChanged);
      await this.sendReadFunctionRequest(command);
    });
  }

  async initGATTConnection(isReconnecting = false) {

    if (this.rxChar)
      try {
        this.rxChar.removeAllListeners();
        await this.rxChar.stopNotifications();
      } catch (e) {
        console.error(e);
        this.debug(`error while stopping notifications`);
        this.debug(e);
      }

    try {
      await super.initGATTConnection(isReconnecting);
      const gattServer = await this.getGATTServer();

      this.txRxService = await gattServer.getPrimaryService(
        this.constructor.TX_RX_SERVICE
      );
      this.rxChar = await this.txRxService.getCharacteristic(
        this.constructor.NOTIFY_CHAR_UUID
      );
      this.txChar = await this.txRxService.getCharacteristic(
        this.constructor.WRITE_CHAR_UUID
      );
      await this.rxChar.startNotifications();
    } catch (e) {
      console.error(e);
      this.setError(e.message);
    }

    // connecting for one poll: the poll itself is the first request
    if (this.disconnectBetweenPolls) return;
    try {
      // FIXME not really needed?
      await this.getBuffer(0x03);
    } catch (e) {
      console.error(e);
      this.debug(`Error encountered calling getBuffer(0x03)`);
    }
    //this.debug(`(${this.getName()}) Connections: ${this.connections++}`)
  }

  async getAndEmitBatteryInfo() {
    return this.request(0x03).then((buffer) => {
      [
        "current",
        "voltage",
        "remainingCapacity",
        "capacity",
        "timeRemaining",
        "cycles",
        "protectionStatus",
        "SOC",
        "FET",
      ].forEach((tag) => this.emitData(tag, buffer));
      for (let i = 0; i < this.numberOfTemps; i++) {
        this.emitData(`temp${i}`, buffer);
      }

      // cells 0-15 - read bits right to left
      let balanceCells0to15 = buffer.readUInt16BE(16);
      for (let i = 0; i < Math.min(16, this.numberOfCells); i++) {
        const bit = (balanceCells0to15 >> i) & 1; // right-to-left
        this.emit(`cell${i}Balance`, bit);
      }

      // cells 16-31 - read bits right to left
      let balanceCells16to31 = buffer.readUInt16BE(18);
      for (let i = 0; i < Math.min(16, this.numberOfCells - 16); i++) {
        const bit = (balanceCells16to31 >> i) & 1; // right-to-left
        this.emit(`cell${16 + i}Balance`, bit);
      }
    });
  }

  async getAndEmitCellVoltages() {
    return this.request(0x4).then((buffer) => {
      for (let i = 0; i < this.numberOfCells; i++) {
        this.emitData(`cell${i}Voltage`, buffer);
      }
    });
  }

  async initGATTInterval() {
    this.debug(
      `${this.getName()}::initGATTInterval pollFreq=${this?.pollFreq}`
    );
    // connect, read, disconnect: BTSensor's own polling
    if (this.disconnectBetweenPolls) return super.initGATTInterval();

    this.intervalID = setInterval(
      async () => {
        this._error = false;
        if (!(await this.device.isConnected())) {
          await this.initGATTConnection(true);
        }
        await this.emitGATT();
      },
      (this?.pollFreq ?? 40) * 1000
    );

    try {
      await this.emitGATT();
    } catch (e) {
      console.error(e);
      this.setError(e.message);
    }
  }

  async deactivateGATT({ betweenPolls = false } = {}) {
    this.debug(`${this.getName()}::deactivateGATT`);

    // FIXME added this. needed any more?
    if (this.intervalID && !betweenPolls) {
      clearInterval(this.intervalID);
    }

    await this.stopGATTNotifications(this.rxChar);
    await super.deactivateGATT();
  }
}

module.exports = JBDBMS;
// Exposed so spec/jbdbms_real_frame.test.js can exercise the real checksum
// against a captured frame instead of re-implementing it.
module.exports.checkSum = checkSum;
