const { Variant } = require('@jellybrick/dbus-next');
const { log } = require('node:console');
const EventEmitter = require('node:events');
const AutoQueue =  require("./Queue.js")
const DistanceManager = require("./DistanceManager")
const OutOfRangeDevice = require("./OutOfRangeDevice.js")
/** 
 * @author Andrew Gerngross <oh.that.andy@gmail.com>
*/


/**
 * {@link module:node-ble}
 */

const BTCompanies = require('./bt_co.json');

// `let`: replaced after a D-Bus reconnect, see resetConnectQueue().
let connectQueue = new AutoQueue()

/*
 * BlueZ can end up reporting a device as Connected while the kernel has no
 * link to it (seen on bluez 5.66 when an LE link drops during connection
 * setup). In that state a D-Bus Disconnect() never returns and
 * ServicesResolved never changes, so every un-timed await on them hangs for
 * good, and with it the shared connect queue and the poll loop.
 */
// Limits in ms for BlueZ calls that can hang; see BTSensor.GATTTimeouts.
const GATT_TIMEOUTS = { disconnect: 10000, discovery: 5000, resolve: 20000 }
const STALE_STRIKES = 2 // consecutive polls with a stale-link symptom before notifying
// A device that is simply switched off also loses its object, so do not
// interrupt everyone's scanning on every poll for it.
const DISCOVERY_RESTART_MIN_INTERVAL_MS = 5 * 60 * 1000
// Connect timings of a polled sensor (see connectDevice() and pollGATT()):
//  slow:    an attempt that ran this long (timeout or late abort) was pending
//           in bluetoothd long enough that an immediate retry can end stale.
//  instant: a Connect that returns this fast did not reach the controller;
//           BlueZ believes it is still connected (the stale link itself).
const CONNECT_TIMINGS = { slow: 15000, instant: 100 }

class TimeoutError extends Error {}

/*
 * When the adapter's LE scan stalls (seen on an RTL8761BU dongle: Discovering
 * stays true but no advertisements arrive), BlueZ drops its temporary device
 * objects after TemporaryTimeout (30 s). Calls on the vanished object then fail
 * with this error, and a GATT sensor polled less often than that never gets a
 * successful connect to bring scanning back.
 */
function isMissingObjectError(e) {
    const type = e?.type ?? ""
    // A stale GATT service/characteristic proxy is not a missing device
    if (/org\.bluez\.Gatt|\/service[0-9a-f]{4}/i.test(e?.message ?? "")) return false
    // node-ble's own wording when the cached proxy lost the Device1 interface
    return /UnknownObject|UnknownMethod/.test(type) ||
        /doesn't exist|UnknownObject|UnknownMethod|interface not found in proxy object/.test(e?.message ?? "")
}

/**
 * Rejects with a TimeoutError if `promise` has not settled within `ms`.
 * The underlying operation is not cancelled; its late result is ignored.
 */
function withTimeout(promise, ms, message) {
    let timer
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new TimeoutError(message)), ms)
    })
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * @global A map of company names keyed by their Bluetooth ID
 * {@link ./sensor_classes/bt_co.json} file derived from bluetooth-sig source:
 * {@link https://bitbucket.org/bluetooth-SIG/public/src/main/assigned_numbers/company_identifiers/company_identifiers.yaml}
 */

const BTCompanyMap=new Map()

BTCompanies.company_identifiers.forEach( (v) =>{
    BTCompanyMap.set(v.value, v.name)
})

/**
 * @function signalQualityPercentQuad
 * 
 * Utility to convert RSSI (Bluetooth radio strength signal) 
 * decibel values to a linear percentage 
 * 
 * See {@link  https://www.intuitibits.com/2016/03/23/dbm-to-percent-conversion/ }
 * 
 * 
 */

function signalQualityPercentQuad(rssi, perfect_rssi=-20, worst_rssi=-85) {
    const nominal_rssi=(perfect_rssi - worst_rssi);
    var signal_quality =
    (100 *
    (perfect_rssi - worst_rssi) *
    (perfect_rssi - worst_rssi) -
    (perfect_rssi - rssi) *
    (15 * (perfect_rssi - worst_rssi) + 62 * (perfect_rssi - rssi))) / 
    ((perfect_rssi - worst_rssi) * (perfect_rssi - worst_rssi));
    
    if (signal_quality > 100) {
        signal_quality = 100;
    } else if (signal_quality < 1) {
        signal_quality = 0;
    }
    return Math.ceil(signal_quality);
}

 

/**
 * @classdesc Class that all sensor classes should inherit from. Sensor subclasses 
 * monitor a BT peripheral and emit changes in the sensors's value like "temp" or "humidity"
 * @class BTSensor
 * @abstract
 * @extends EventEmitter
 * 
 * @requires module:@naugehyde/node-ble/Device
 * @requires module:@naugehyde/node-ble/BusHelper
 * 
 */

class BTSensor extends EventEmitter {

    /**
     // A connect in flight when the bus died never settles and would block the old queue forever.
     * Replace the shared connect queue. The plugin calls this after a D-Bus
     * reconnect so sensors created on the new bus are not queued behind a
     * connect that was in flight on the old one and can never complete.
     */
    static resetConnectQueue(){
        connectQueue = new AutoQueue()
    }
 
    static DEFAULTS = require('./plugin_defaults.json');
    static DistanceManagerSingleton= new DistanceManager({DISTANCE_FIND_LAST_FEW_SAMPLE_TIME_FRAME_MILLIS:60000}) 

    static IsRoaming = false;

    // Overridable (tests use short values); read at call time.
    static GATTTimeouts = GATT_TIMEOUTS
    static ConnectTimings = CONNECT_TIMINGS

    static SensorDomains={
        unknown: { name: "unknown", description: "Unknown sensor domain "},
        environmental: { name: "environmental", description: "Sensors that measure environmental conditions - air temperature, humidity etc."},
        electrical: { name: "electrical", description: "Electrical sensor - chargers, batteries, inverters etc."},
        propulsion: { name: "propulsion", description: "Sensors that measure engine state"},
        tanks: { name: "tanks", description: "Sensors that measure level in tanks (gas, propane, water etc.) "},
        load: { name: "load", description: "Sensors that measure load, force, or tension"},
        beacons: { name: "beacons", description: "iBeacon/Eddystone sensor tags"}
    }
    static batteryStrengthTag="batteryStrength"

    static Domain = this.SensorDomains.unknown   

    _currentValues = {}
    /**
     * 
     * @param {module:node-ble/Device} device 
     * @param {*} config 
     * @param {*} gattConfig 
     */
    constructor(device, config={}, gattConfig={}) {
        super()
  
        this.device=device

        Object.assign(this,config)
        Object.assign(this,gattConfig)

        this._state = "UNKNOWN"
    }
    /**
     * @function _test Test sensor parsing
     * 
     * @example
     * 
     * 1) from a command line execute:
     *      bluetoothctl scan on
     * 
     * 2) from the command line execute:
     *      bluetoothctl devices
     *    until you see your device
     * 
     * 3) from the command line execute: 
     *      bluetoothctl info [your device's mac address]
     * 
     * 4) copy the sensor's Manufacturer Data or Service Data (whichever advertises your sensor's values)
     * 
     * 5) format the string of data so it's just the hex value separated by a space
     * 
     * 6) from the command line execute:
     *      node
     * 
     * 7) from the node prompt execute: 
     *      const MySensorClass = require('./path_to_my_sensor_class/MySensorClass')
     * 
     * 8) from the node prompt execute:
     *      const myData = <string of data you captured and formatted>
     *      const optionalDecryptionKey = <the encryption key for your sensor>
     *      MySensorClass._test(myData,optionalDecryptionKey)
     * 
     * You should see your data parsed and formated on the console
     * If you don't, it's possible your sensor is doing its parsing in the 
     * BTSensor::propertiesChanged function or the encryption key is invalid.
     * 
     * Errors will occur if the data string is incomplete
     * 
     * Unusual values are likely to appear if the data string is encrypted 
     * and you didn't provide a decryption key 
     * 
     * @static 
     * @param {string} data string formatted as "AE FF 45..." which is more or less how Bluetoothctl presents it
     * @param {string|null} key encryption key (optional)
     * 
     */
    static _test(data, key, config={}){
        var b = Buffer.from(data.replaceAll(" ",""),"hex")
        const d = new this(null,config)
        d.initSchema() 
        Object.keys(d.getPaths()).forEach((tag)=>{
                d.on(tag,(v)=>console.log(`${tag}=${v}`))
        })
        if (key) {
            d.encryptionKey = key
            b = d.decrypt(b)
            console.log(b)
        }
        d.emitValuesFrom(b)
        d.removeAllListeners()
    
    }
    
    //static utility Functions
    /**
     * 
     * @param {*} v1 
     * @param {*} v2 
     * @returns NaN if v1 equals v2 otherwise, v1
     */
    static NaNif(v1,v2) {  return (v1==v2)?NaN:v1 }
    
    
    /**
     * 
     * Following three functions are direct to DBUS functions to get 
     * around node-ble's not always reliable and not always persistent 
     * property get methods
     * 
     * Subclasses do not need to call these functions
     * except in static ::identify(device) functions
     * 
     * ::_getPropsProxy(device) need never be called by any subclass
     * 
     * Instances do not to call these functions at all. 
     * Instance device property gets are handled by the BTSensor class implementation
     * 
     * @todo duplicate and derive a better {@link module:node-ble}
     * 
     */        
    static async _getPropsProxy(device){
    
        if (!device._propsProxy) {
            const objectProxy  = await device.helper.dbus.getProxyObject(device.helper.service, device.helper.object)
            device._propsProxy = await objectProxy.getInterface('org.freedesktop.DBus.Properties')
        }
        return device._propsProxy 
    }

    static async getDeviceProps(device, propNames=[]){
        const _propsProxy = await this._getPropsProxy(device)
        const rawProps = await _propsProxy.GetAll(device.helper.iface)
        const props = {}
        for (const propKey in rawProps) {
            if (propNames.length==0 || propNames.indexOf(propKey)>=0)
                props[propKey] = rawProps[propKey].value
        }
        return props
    }
    static async getDeviceProp(device, prop){
        const _propsProxy = await this._getPropsProxy(device)
        try{
            const rawProps = await _propsProxy.Get(device.helper.iface,prop)
            return rawProps?.value 
        }
        catch(e){
            return null //Property $prop (probably) doesn't exist in $device
        }
    }  
    //End static utitity functions
    
        
    
    //static identity functions

    static identify(device){
        throw new Error("BTSensor is an abstract class. ::identify must be implemented by the subclass")
    }

    static DisplayName() { return `${this.name} (${this.Domain.name}) `}

    /**
     * getManufacturerID is used to help ID the manufacturer of a device
     * 
     * NOTE: Not all devices advertise their ManufacturerID in their ManufacturerData key
     * 
     * @param {Device} device 
     * @returns the numeric ID of a device's manufacturer iff the device
     *          advertises ManufacturerData otherwise, null
     * 
     */
    static async getManufacturerID(device){
        const md = await this.getDeviceProp(device,'ManufacturerData')
        if (!md) return null 
        const keys = Object.keys(md)
        if (keys && keys.length>0){
            return parseInt(keys[keys.length-1])
        }
        return null
    }

    //END static identity functions

    _debugLog=[]
    _errorLog=[]
    _error = false

    

    getErrorLog(){
        return this._errorLog
    }
    getDebugLog(){
        return this._debugLog
    }

    debug(message){
        if (this._app)
            this._app.debug(`(${this.getName()} ${this.getMacAddress()}) ${message}`)
        else
            console.log(`(${this.getName()} ${this.getMacAddress()})) ${message}`)
        this._debugLog.push({timestamp:Date.now(), message:message})
        this._debugLog = this._debugLog.slice(-100);
    }

    unsetError(){
        this._error=false
        this.emit("errorDetected", false)
    }

    setError(message){
        
        if (this._app){
            this._app.debug(`(${this.getName()} ${this.getMacAddress()}) ${message}`)
            this._app.setPluginError(`(${this.getName()} ${this.getMacAddress()}) ${message}`)
        }
        else
            console.log(`(${this.getName()} ${this.getMacAddress()}) ${message}`)

        this._errorLog.push({timestamp:Date.now(), message:message})
        this._errorLog = this._errorLog.slice(-100);
        this._error=true
        this.emit("errorDetected", true)
    }

    //Instance Initialization functions
    /**
     * 
     * init() initializes the sensor adding metadata as appropriate
     * as well as initializing any other instance-specific values
     * subclasses must call await super.init()
     *  
     */


    async initSchema(){
        this._schema = {
            type: "object",
            title: this.getName(),
            properties:{
                active: {title: "Active", type: "boolean", default: true },
                discoveryTimeout: {title: "Device discovery timeout (in seconds)", 
                    type: "integer", default:30,
                    minimum: 10,
                    maximum: 600 },

                params:{
                    title:`Device parameters`,
                    type:"object",
                    properties:{
                        noContactThreshold: {title: "If no contact (in seconds), raise warning. Set to 0 to disable", 
                        type: "integer", 
                        minimum: 0,
                        maximum: 600,
                        default: 2*(this?.discoveryTimeout??30) }
                    }
                },
                paths:{
                    title:"Signalk Paths",
                    description: `Signalk paths to be updated when the device's values change`,
                    type:"object",
                    properties:{}
                }
            }
        }

		if (this.hasGATT()){

			this._schema.properties.gattParams={
				title:`GATT Specific device parameters`,
				description: this.getGATTDescription(),
				type:"object",
                required:[],
				properties:{
                    useGATT: {title: "Use GATT connection", type: "boolean", default: true },
                    pollFreq: { type: "number", title: "Polling frequency in seconds"}
                }
			}
		} else{
            this._schema.properties.params.properties.minUpdateInterval=                        
                {title: "Minimum update interval in milliseconds (0 to disable rate limiting).", 
                type: "integer", 
                minimum: 0,
                default: 0 }
        }


        //create the 'name' parameter
        this.addDefaultParam("name")
            .default=this?.currentProperties?.Name

        //create the 'location' parameter

        //this.addDefaultParam("location")

        //create the 'RSSI' parameter 
        this.addDefaultPath("RSSI","sensors.RSSI")
        this.getPath("RSSI").read=()=>{return this.getRSSI()}
        this.getPath("RSSI").read.bind(this)

		//create the 'reachable' path. Unlike RSSI it has no read function:
		//its value is pushed by the contact hooks (see ::setReachable), not
		//pulled from a data buffer, so ::emitValuesFrom must never touch it.
		this.addDefaultPath("reachable","sensors.reachable")

    }
    async init(){
        if (!this.currentProperties) // useful for testing fake device instances that set the currentProperties explicitly
            this.currentProperties = await this.constructor.getDeviceProps(this.device)
        this.setState("INITIALIZING");
        await this.initSchema()

        this.initListen()
        if ( this.device instanceof OutOfRangeDevice)
            this.setState("OUT OF RANGE")
        else
            this.setState("DORMANT")

    }

    initListen(){
        this.listen()
    }
    async activate(config, plugin){
        this.setState("ACTIVATING")
        this.unsetError()

        if (config.paths){

		//Backfill paths added to the schema after this config was last
		//saved. createPaths/initPaths only wire tags whose config.paths[tag]
		//is defined, so a path absent from an older saved config would never
		//get a listener. A key that is undefined (vs "") means the schema
		//property did not exist at save time; an intentionally-blanked path
		//is "" and is left untouched.
		Object.keys(this.getPaths()).forEach((tag)=>{
			if (config.paths[tag]===undefined){
				const schemaDef=this.getPath(tag)
				if (schemaDef && schemaDef.default!==undefined)
					config.paths[tag]=schemaDef.default
				}
			})
            this.createPaths(config,plugin.id)
            this.initPaths(config,plugin.id)
            this.debug(`Paths activated for ${this.getDisplayName()}`);
        }
        if (this.usingGATT()){
            try {
                await this.activateGATT()
            } catch (e) {
                this.setError(`GATT services unavailable.`)
                throw new Error(`GATT services unavailable for ${this.getName()}. Reason: ${e}`)
            }
        } else {
            this.setState("ACTIVE")
        }
        this._active = true
        this._error = false

        this._propertiesChanged(this.currentProperties, false)

    }

    async getGATTServer(){
        if (!this._gattServer)
            // node-ble's gatt() waits for ServicesResolved without a limit
            this._gattServer = await withTimeout(
                this.device.gatt(),
                BTSensor.GATTTimeouts.resolve,
                `GATT services not resolved after ${BTSensor.GATTTimeouts.resolve}ms`
            )
        return this._gattServer
    }
    async activateGATT(isReconnecting=false){
        this.setState("ACTIVATING GATT")
        if (this.pollFreq) {
            // Each poll connects again when it needs to, so a failed Connect here must
            // not end the sensor: after an SK restart one Connect can hang in a scan race
            // (2026-12-16 15:32) and the sensor was then never polled again.
            let connected = true
            try {
                await this.initGATTConnection(isReconnecting)
            } catch (e) {
                connected = false
                this.debug(`First connect failed (${e.message}); polling again in ${this.pollFreq}s.`)
                this.setError(`Unable to connect: ${e.message}`)
                // Cancels a Connect that bluetoothd may still have pending.
                await this.deactivateGATT().catch((e) =>
                    this.debug(`Error disconnecting after the failed connect: ${e.message}`))
            }
            if (connected && this.keepConnected) this._keptLinkSince = Date.now()
            await this.initGATTInterval(connected)
            return
        }
        await this.initGATTConnection(isReconnecting)
        await this.initGATTNotifications()
        
    }

    async stopAllGATTNotifications(){
        if (this._gattServer) { //getGATTServer() was called which calls node-ble's Device::gatt() which needs cleaning up after
            (await this._gattServer.services()).forEach(async (uuid) => {
                await this._gattServer.getPrimaryService(uuid).then(async (service) => {
                (await service.characteristics()).forEach(async (uuid) => {
                    (await service.getCharacteristic(uuid)).helper.removeListeners();
                });
                service.helper.removeListeners();
                });
                this._gattServer.helper.removeListeners();
            });        
        }
    }
    async deactivateGATT(){
        this._keptLinkSince = undefined
        if (this.device) {
            this.debug(`Disconnecting from GATT server...`)
            await this.deviceDisconnect()  
        }
    }

    /**
     * Add a metadatum instance to the sensor instance
     *  
     * @param {String} tag
     * @param  {...any} args 
     * @returns {this.Metadatum} the new metadatum instance
     */

    addMetadatum(tag, ...args){

        const md = {}
        if (args[0]) md.unit = args[0]
        if (args[1]) md.title = args[1]
        if (args[2]) md.read = args[2]
        if (args[3]) md.gatt = args[3]
        if (args[4]) md.type = args[4]
     
        return this.addPath(tag,md)
    }

    addParameter(tag, param){

        if (!param.type)
            param.type="string"

        if (param.isRequired) {
            if (!Object.hasOwn(this._schema.properties.params, "required"))
                this._schema.properties.params.required=[tag]
            else
                this._schema.properties.params.required.push(tag)
        }
        this._schema.properties.params.properties[tag]=param
        return this._schema.properties.params.properties[tag]
    }

    addPath(tag, path){
        if (!path.type)
            path.type="string"

        if (path.isRequired) {
            if (!Object.hasOwn(this._schema.properties.paths, "required"))
                this._schema.properties.paths.required=[tag]
            else
                this._schema.properties.paths.required.push(tag)
        }

        if (!path.pattern)
            path.pattern=//"^(?:[^{}\\s]*\\{[a-zA-Z0-9]+\\}[^{}\\s]*|[^{}\\s]*)$"
                // blank is allowed: it means "do not publish this value"
                "^(((\\{[a-zA-Z0-9]+\\}|[a-zA-Z0-9]+))(\\.(\\{[a-zA-Z0-9]+\\}|[a-zA-Z0-9]+))*)?$"
        this._schema.properties.paths.properties[tag]=path
        return this._schema.properties.paths.properties[tag]
    }
   
    addGATTParameter(tag, param){

        if (!param.type)
            param.type="string"

        if (param.isRequired) {
            if (!Object.hasOwn(this._schema.properties.gattParams, "required"))
                this._schema.properties.gattParams.required=[tag]
            else
                this._schema.properties.gattParams.required.push(tag)
        }
        return this._schema.properties.gattParams.properties[tag]=param
    }

    addDefaultPath(tag,defaultPath){
        const path = defaultPath.split('.').reduce((obj, k) => obj?.[k], BTSensor.DEFAULTS)
        return this.addPath(tag,Object.assign({}, path))
    }

    addDefaultParam(tag,required=false){        
        const param = Object.assign({}, BTSensor.DEFAULTS.params[tag])
        param.isRequired=required
        return this.addParameter(tag,param)
    }

    getJSONSchema(){
        return this._schema
    }

    //GATT Initialization functions
    /**
    * Subclasses providing GATT support should override this method  
    * 
    * initGATTFunction is where subclasses are expected to connect to their devices and
    * make any GATTServer and GATTCharacteristic connections necessary
    * 
    * see: VictronBatteryMonitor for an example
    */ 

    async initGATTConnection(isReconnecting=false, retries=5, retryInterval=3){
        await this.connectDevice(isReconnecting,retries, retryInterval);
    }
    /**
    * Subclasses providing GATT support should override this method  
    * 
    * initGATTNotifications() is where subclasses are expected setup listeners to their
    * GATTCharacteristics and emit values when received
    * 
    * see: VictronBatteryMonitor for an example
    */ 
    async initGATTNotifications(){
        throw new Error("::initGATTNotifications() should be implemented by the BTSensor subclass")
    }

    isConnected(){
        return this?._connected??false
    }
    async connectDevice( isReconnecting, retries=5, retryInterval=3, autoReconnect=false){
        let lastError;
        for (let attempts = 0; attempts<retries; attempts++) {
            const attemptStarted = Date.now()
            try
            {
                this.debug( `Trying to connect (attempt # ${attempts +1}) to Bluetooth device.` );
                await this.deviceConnect(isReconnecting, autoReconnect);
                return this.device
            }

            catch (e){
                lastError = e;
                // A Connect that hung in bluetoothd (our timeout, or its own late
                // le-connection-abort-by-local) can leave it half done. A retry then
                // "succeeds" at once without reaching the controller and leaves BlueZ
                // marked Connected with no link (the stale state recordStaleSymptom()
                // watches for). Polled sensors give up and let the next poll try again;
                // the poll's own disconnect cancels the pending Connect. Short aborts
                // are harmless and still retried.
                const elapsed = Date.now() - attemptStarted
                if (this.pollFreq &&
                    (e instanceof TimeoutError || elapsed >= BTSensor.ConnectTimings.slow)) {
                    this.debug(`Connect failed after ${elapsed}ms; not retrying until the next poll.`)
                    this._slowConnectFailed = true
                    throw e
                }
                this.debug(`Error connecting to device. Retrying... `);
                await new Promise((r) => setTimeout(r, retryInterval*1000));

            }
        }
        throw new Error(`(${this.getName()}) Unable to connect to Bluetooth device after ${retries} attempts: ${lastError?.message}`)
    }
    setConnected(state){
        this._connected=state
        this.setState(state?"CONNECTED":"DISCONNECTED")
    }

    isError(){
        return this._error
    }
    deviceConnect(isReconnecting=false, autoReconnect=false, timeout=30000) {
     
        return connectQueue.enqueue( async ()=>{
            this.debug(`Connecting... ${this.getName()}`)
            this.setState("CONNECTING")
            if (!isReconnecting){
                this.device.on("disconnect", () => {
                    this.debug("Device disconnected.")
                    this.setConnected(false)
                })
                this.device.on("connect",  () => {
                    this.debug("Device connected.")
                    this.setConnected(true)
                })    
            }
            // Must reject: a throw inside the timer is an uncaught exception and the queue never moves on.
            let connectTimeoutID
            const connectTimeout = new Promise((_, reject) => {
                connectTimeoutID = setTimeout(() => {
                    const e = `Connect timed out. Unable to connect after ${timeout}ms.`
                    this.setError(e)
                    reject(new TimeoutError(e))
                }, timeout)
            })
            this._lastConnectCallMs = undefined
            try {
                const callStarted = Date.now()
                await Promise.race([this.device.helper.callMethod('Connect'), connectTimeout])
                this._lastConnectCallMs = Date.now() - callStarted
                await new Promise(resolve => setTimeout(resolve, 2000));
            } catch (e) {
                this.debug(e)
                throw e instanceof TimeoutError ? e : new Error(e.message)
            }
            finally {
                clearTimeout(connectTimeoutID)
            }
            this.setConnected(true)
            this._lastContact = Date.now()
            this.debug(`Connected to ${this.getName()}`)
            
            if (!isReconnecting) {
              this.device.helper.on(
                    "PropertiesChanged",
                    (propertiesChanged) => {
                        if ("Connected" in propertiesChanged) {
                            const { value } = propertiesChanged.Connected;
                            if (value) {
                                this.device.emit("connect", { connected: true });
                            } else {
                                this.device.emit("disconnect", { connected: false });
                            }
                        }
                    }
                );
                     
                if (autoReconnect){
                    this.device.on("disconnect", async () => {

                    if (this.isActive()) {
                    this.debug(
                        `Device disconnected. Attempting to reconnect to ${this.getName()}`
                    );
                    try {
                        await this.deactivateGATT();
                        await this.activateGATT(true);
                        this.debug(`(${this.getName()}) Device reconnected.`);
                    } catch (e) {
                        this.setError(
                        `Error while reconnecting: ${
                            e.message
                        }`
                        );
                        this.debug(
                        `Error while reconnecting: ${
                            e.message
                        }`
                        );
                        this._app.debug(e);
                    }
                    }
                });
                }
            }

            try {

               /* CAUTION: HACK AHEAD 

                    Bluez for some cockamamie reason (It's 2025 for chrissake. 
                    BLUETOOTH ISN'T JUST FOR DESKTOPS ANYMORE, BLUEZ DEVS!)
                    SUSPENDS scanning while connected to a device.

                    The next line of code gives the scanner a kick in the arse, 
                    starting it up again so, I dunno, another device might be able 
                    to connect and sensor classes could maybe get beacon updates.

                    You know, the little things.
                */
                await this.restartDiscovery("resume scanning after connect")
                
            } catch (e){
                //probably ignorable error. probably.
                console.log(e)
            }
              /* END HACK*/
                 
        })

    }
    async deviceDisconnect(){
        try {
            await this.stopAllGATTNotifications()
            const ms = BTSensor.GATTTimeouts.disconnect
            await withTimeout(this.device.disconnect(), ms, `Disconnect did not return within ${ms}ms`)
        } finally {
            // BlueZ may drop and recreate the device's GATT objects before the next
            // connect; a cached server would then hand out dead proxies.
            this._gattServer = undefined
            this.setConnected(false)
        }
    }

    /**
     * Counts consecutive polls that show the stale-link symptom and raises a
     * notification once STALE_STRIKES is reached. Recovery (for example
     * `bluetoothctl power off && bluetoothctl power on`) is left to the user.
     */
    recordStaleSymptom(reason, conclusive=false){
        this._staleStrikes = (this._staleStrikes ?? 0) + 1
        // A conclusive symptom needs no second poll to confirm it.
        if (conclusive) this._staleStrikes = Math.max(this._staleStrikes, STALE_STRIKES)
        this.debug(`Stale BlueZ connection symptom ${this._staleStrikes}/${STALE_STRIKES}: ${reason}`)
        if (this._staleStrikes < STALE_STRIKES || this._staleNotified) return
        this._staleNotified = true
        const message = `GATT polling of ${this.getName()} is stuck (${reason}). ` +
            `If it does not recover, power-cycle the Bluetooth adapter.`
        this.setError(message)
        this.emitNotification(this.staleNotificationPath(), "alarm", message)
    }

    clearStaleSymptom(){
        this._staleStrikes = 0
        if (!this._staleNotified) return
        this._staleNotified = false
        this.unsetError()
        this.emitNotification(this.staleNotificationPath(), "normal",
            `GATT communication with ${this.getName()} restored`, [])
    }

    staleNotificationPath(){
        return `notifications.sensors.${this.macAndName()}.staleConnection`
    }

    /**
     * StopDiscovery + StartDiscovery, re-applying the discovery filter the
     * plugin started with (BlueZ forgets a client's filter on StopDiscovery).
     * Each step is time-limited and its failure only logged.
     */
    async restartDiscovery(reason){
        const adapter = this._adapter
        if (!adapter?.helper) return
        this.debug(`Restarting discovery: ${reason}`)
        const ms = BTSensor.GATTTimeouts.discovery
        const step = async (name, ...args) => {
            try {
                await withTimeout(adapter.helper.callMethod(name, ...args), ms, `${name} timed out`)
            } catch (e) {
                this.debug(`${name} failed: ${e.message}`)
            }
        }
        await step('StopDiscovery')
        if (adapter._discoveryFilter)
            await step('SetDiscoveryFilter', adapter._discoveryFilter)
        await step('StartDiscovery')
    }

    async restartDiscoveryForMissingObject(reason){
        const now = Date.now()
        if (now - (this._lastDiscoveryRestart ?? 0) < DISCOVERY_RESTART_MIN_INTERVAL_MS) return
        this._lastDiscoveryRestart = now
        await this.restartDiscovery(reason)
    }

    /**
     * @returns {Promise<{present: boolean|undefined, connected: boolean|undefined}>}
     * present is false when BlueZ no longer has the device object.
     */
    async probeDevice(){
        try {
            const connected = await withTimeout(this.device.isConnected(), BTSensor.GATTTimeouts.discovery,
                'Connected property read timed out')
            return { present: true, connected }
        } catch (e) {
            if (isMissingObjectError(e)) return { present: false, connected: false }
            this.debug(`Unable to read Connected property: ${e.message}`)
            return { present: undefined, connected: undefined }
        }
    }

    async isDeviceConnected(){
        try {
            return await withTimeout(this.device.isConnected(), BTSensor.GATTTimeouts.discovery,
                'Connected property read timed out')
        } catch (e) {
            this.debug(`Unable to read Connected property: ${e.message}`)
            return undefined
        }
    }

    async stopGATTNotifications(gattCharacteristic) {
        if (gattCharacteristic){
            gattCharacteristic.removeAllListeners()

            try{
                if (await gattCharacteristic.isNotifying())
                    await gattCharacteristic.stopNotifications();
            } catch (e){
                this.debug(`Error stopping notifications: ${e.message}`)
            }
        }
    }
    /**
     * The function calls #emitGATT() at the specified interval then calls deactivateGATT() 
     * which disconnects from the device. With keepConnected the link stays open between
     * polls and is only closed when a poll fails or the sensor stops.
     */

    async initGATTInterval(pollNow=true){
        // Without a connect made just before, the first poll is judged like any other.
        this._gattPolls = pollNow ? 0 : 1
        this._stopped = false
        if (pollNow) this.pollGATT()
        this.intervalID = setInterval(() => this.pollGATT(), this.pollFreq*1000)
    }

    /**
     * One poll: connect, emitGATT(), disconnect (or, with keepConnected,
     * emitGATT() over the link left open by an earlier poll). Watches for the stale BlueZ
     * link described at GATT_TIMEOUTS and reports it via recordStaleSymptom().
     */
    async pollGATT(){
        // A poll that is still stuck must not get a second one stacked on top.
        if (this._gattPollRunning) {
            this.debug(`Previous GATT poll still running, skipping this one`)
            return
        }
        this._gattPollRunning = true
        let stale = null
        let conclusive = false
        let keepLink = false
        const firstPoll = this._gattPolls++ === 0
        this._lastConnectCallMs = undefined
        this._slowConnectFailed = false
        try {
           const { present, connected } = await this.probeDevice()
           if (present === false) {
               stale = "device object gone from BlueZ: device off, or scan stalled"
               await this.restartDiscoveryForMissingObject(stale)
               throw new Error(stale)
           }
           const reuseLink = this._keptLinkSince !== undefined && connected === true
           if (this._keptLinkSince !== undefined && !reuseLink) {
               const age = Math.round((Date.now() - this._keptLinkSince)/1000)
               this.debug(`Kept link was lost; it had been open for at most ${age}s. Reconnecting.`)
               // Drops the old link's listeners, which would otherwise fire twice.
               await this.deactivateGATT().catch((e) =>
                   this.debug(`Error cleaning up the lost link: ${e.message}`))
           }
           if (!reuseLink) {
               // A poll that does not keep its link ends with a disconnect, so a device
               // that BlueZ still calls connected at the start of a later poll is a stale link.
               if (!firstPoll && connected === true)
                   stale = "still connected at the start of a poll"
               try {
                   await this.initGATTConnection(true);
               } catch (e) {
                   if (isMissingObjectError(e)) {
                       stale = "device object gone from BlueZ: device off, or scan stalled"
                       await this.restartDiscoveryForMissingObject(stale)
                   }
                   throw e
               }
           }
           await this.emitGATT();
           // stopListening() may have run meanwhile: then nobody would close the link later.
           keepLink = !!this.keepConnected && !this._stopped
           if (keepLink && !reuseLink) this._keptLinkSince = Date.now()
           stale = null
           this.clearStaleSymptom()
           if (this._error) this.unsetError()
         } catch (error) {
           this.debug(error);
           this.setError(`Unable to emit values for device: ${error.message}`);
           // Each poll ends disconnected, so a Connect that returned at once without
           // giving a working link means BlueZ is stuck believing it is connected.
           if (!firstPoll && this._lastConnectCallMs !== undefined &&
               this._lastConnectCallMs < BTSensor.ConnectTimings.instant) {
               stale = `Connect returned in ${this._lastConnectCallMs}ms without a link`
               conclusive = true
           }
         } finally {
           if (!keepLink) await this.deactivateGATT().catch((e) => {
             this.debug(`Error deactivating GATT Connection: ${e.message}`);
             if (e instanceof TimeoutError) {
               // A hung Connect followed by a Disconnect that never returns is the
               // kernel losing the link it just made (2026-12-12 19:17 capture):
               // no need to wait for a second poll to be sure.
               if (this._slowConnectFailed) {
                   stale = "Connect hung, then Disconnect never returned"
                   conclusive = true
               } else stale = stale ?? "Disconnect never returned"
             }
           });
           if (stale) this.recordStaleSymptom(stale, conclusive)
           this.setState("WAITING");
           this._gattPollRunning = false
        }
    }

    /**
     * ::propertiesChanged() is a callback function invoked when the device's properties change
     * 
     * NOTE: The function mucks about with node-ble internal functions to help make sure the
     * DBUS connection stays alive, doesn't tax resources and doesn't spit out spurious errors.
     */
    initPropertiesChanged(){
        let lastPropsChanged = -1
        this.device.helper._prepare()
        const onProps = ((props)=> {
                if ( this.minUpdateInterval && 
                     lastPropsChanged>0 && 
                     (Date.now() - lastPropsChanged) < this.minUpdateInterval) {
                        // NOTE remove this debug statement to reduce workload - eg when over 100 dupes/s may need to be dropped
                        // this.debug(`Ignoring properties changed. Last update was ${Date.now() - lastPropsChanged} ms ago.`)
                    return
                }
                try{
                    this._propertiesChanged(props)
                    lastPropsChanged = Date.now()
                }
                catch(error){
                    this.debug(`Error occured on ${this.getNameAndAddress()}: ${error?.message??error}`)
                    this.debug(error)
                }
            })
        this.device.helper.on("PropertiesChanged", onProps)
        this.initInterfacesAdded(onProps)
     }

    /*
     * BlueZ drops a device object TemporaryTimeout (30 s) after its last
     * advertisement and recreates it on the next one. The advertisement that
     * recreates it arrives in ObjectManager.InterfacesAdded, not in
     * PropertiesChanged, so sensors that advertise less often than every 30 s
     * (e.g. MJWSD05MMC) would never see their data. Feed those props in too.
     */
    initInterfacesAdded(onProps){
        const bus = this.device?.helper?.dbus
        const path = this.device?.helper?.object
        if (!bus || !path || typeof bus.getProxyObject !== "function") return
        this._stopInterfacesAdded?.()
        let stopped = false
        let om, listener
        this._stopInterfacesAdded = () => {
            stopped = true
            if (om && listener) om.removeListener("InterfacesAdded", listener)
            this._stopInterfacesAdded = undefined
        }
        BTSensor._getObjectManager(bus).then((objectManager) => {
            if (stopped) return
            om = objectManager
            listener = (addedPath, interfaces) => {
                if (addedPath !== path) return
                const props = interfaces?.["org.bluez.Device1"]
                if (!props) return
                this.debug(`Device object re-added by BlueZ for ${this.getNameAndAddress()}`)
                onProps(props)
            }
            om.on("InterfacesAdded", listener)
        }).catch((e) => this.debug(`Unable to watch InterfacesAdded: ${e?.message ?? e}`))
    }

    static _getObjectManager(bus){
        if (!BTSensor._objectManagers) BTSensor._objectManagers = new WeakMap()
        let p = BTSensor._objectManagers.get(bus)
        if (!p) {
            p = bus.getProxyObject("org.bluez", "/")
                .then((obj) => obj.getInterface("org.freedesktop.DBus.ObjectManager"))
            p.catch(() => BTSensor._objectManagers.delete(bus))
            BTSensor._objectManagers.set(bus, p)
        }
        return p
    }
    //END instance initialization functions

    //Metadata functions

    getPath(tag){
        return this._schema.properties.paths.properties[tag]
    }

    getPaths(){
        return this._schema.properties.paths.properties
    }
    getParams(){
        return this._schema.properties.params.properties
    }
    getParameter(param){
        return this.getParams()[param]
    }
    getGATTParams(){
        return this._schema.properties.gattParams.properties
       
    }
    //End metadata functions

    //Sensor description functions

    getMacAddress(){
        return this.currentProperties?.Address??"Unknown MAC"
    }

    static ImageFile = "bluetooth-logo.png" 
    static Description = "Bluetooth device"
    static Manufacturer = "Unknown"
    static ImageSrc =  "../bt-sensors-plugin-sk/images/"

    getImageFile(){
        return this.constructor.ImageFile
    }
    getImageSrc(){
        return this.constructor.ImageSrc
    }
    static getImageHTML() {
        return `<img src="${this.ImageSrc}${this.ImageFile}" style="float: left; margin-right: 10px;"  height="150" object-fit="cover" ></img>`
    }

    getImageHTML(){
        return `<img src="${this.getImageSrc()}${this.getImageFile()}" style="float: left; margin-right: 10px;" height="150" object-fit="cover" ></img>`
    }

    getTextDescription(){
        return `${this.getName()} from ${this.getManufacturer()}`
    }

    static getTextDescription(){
        return `${this.name} from ${this.Manufacturer}`
    }

    getDescription(){
        return `<div>${this.getImageHTML()} ${this.getTextDescription()} </div>`
    }

    static getDescription(){
        return `<div>${this.getImageHTML()} ${this.getTextDescription()} </div>`
    }

    getName(){
        const name = this?.name??this.currentProperties.Name
        return name?name:"Unknown"

    }
    sanitizePathKey(str) {
        return str.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '')
    }

    macAndName(){
        if (this.getMacAddress()==null)
            this.debug(`macAndName called with null MAC address for ${this.getName()}`)
        const name = this.sanitizePathKey(this.getName())
        const mac = this.getMacAddress().replaceAll(':', '_')
        return `${name}_${mac}`
    }
    getNameAndAddress(){
        return `${this.getName()} at ${this.getMacAddress()}`
    }
    
    getDisplayName(){
        return `${ this.getName()} (${ this.getMacAddress()} RSSI: ${this.getRSSI()} db / ${this.getSignalStrength().toFixed()}%) ${ this.getBars()}`
    }
    //END sensor description functions


    //Device property functions
    getServiceData(key){
        if (this.currentProperties.ServiceData)
            return this.valueIfVariant (this.currentProperties.ServiceData[key])
        else
            return null

    }

    getManufacturerID(){
        const md = this.currentProperties.ManufacturerData
        if (md){
            const keys = Object.keys(this.valueIfVariant(md))
            if (keys.length>0)
                return parseInt(keys[0])
        }
        return null
    }
    
    getManufacturer(){
        const id = this.getManufacturerID()
        return (id==null)?"Unknown manufacturer":BTCompanyMap.get(parseInt(id))
    }

    getManufacturerData(key=null){
        if (this.currentProperties?.ManufacturerData)
            if (key)
                return this.valueIfVariant (this.currentProperties.ManufacturerData[key])
            else
                return(this.valueIfVariant (this.currentProperties.ManufacturerData))                
        else
            return null
    }

 
    //END Device property functions

    //Sensor RSSI state functions
    
    getRSSI(){
        return this.currentProperties?.RSSI??NaN
    }

    isPaired(){
        return this.currentProperties?.Paired??false
    }

    getSignalStrength(){
        const rssi =  this.getRSSI()
        if (!rssi) 
            return NaN
        return signalQualityPercentQuad(rssi)
    }

    getState(){
        return this._state
    }
    setState(state){
        this._state = state
        this.emit("_state",this._state)
    }

    getDomain(){
        return this.constructor.Domain
    }

    isActive(){
        return this?._active??false
    }
    getBars(){
        const ss =  this.getSignalStrength()
        var bars = ""
      
        if (ss>0)
            bars+= '\u{2582} ' //;"▂ "
        if (ss>=30) 
            bars+= "\u{2584} " 
        if (ss>=60)
            bars+= "\u{2586} " 
        if (ss > 80) 
            bars+= "\u{2588}"
        return bars 

    }

    //End Sensor RSSI state functions
    
    //Sensor GATT state functions

    hasGATT(){
        return false
    }
    usingGATT(){
        return this.useGATT
    }
    getGATTDescription() {
        return ""
    }
    //END Sensor GATT state functions

    //Sensor listen-to-changes functions
   
    /**
     * callback function on a device's properties changing
     * BTSensor subclasses should override this function but call super.propertiesChanged(props) first
     * This function stores the latest broadcast RSSI ServiceData and ManufacturerData in the
     * currentproperties instance variable eliminating the need to make async calls to DBUS for same.
     * 
     * @param {*} props which contains ManufacturerData and ServiceData (where the sensor's data resides)
     * set up by BTSensor::initPropertiesChanged()
     */
    _propertiesChanged(props, live=true){
        if (live)
            this._lastContact=Date.now()

        if (props.RSSI) {
            this.currentProperties.RSSI=this.valueIfVariant(props.RSSI)
            this.emit("RSSI", this.currentProperties.RSSI) //tell any RSSI listeners of the new value
        }
        if (props.ServiceData)
            this.currentProperties.ServiceData=this.valueIfVariant(props.ServiceData) 

        if (props.ManufacturerData)
            this.currentProperties.ManufacturerData=this.valueIfVariant(props.ManufacturerData)
        if (this.isActive()){
			if (live) this.setReachable(true)  //Set 'reachable' if device is live
            this.propertiesChanged(props)
		}
	}

     /**
     * Set the reachability state of the sensor and emit a "reachable" event.
     * Emits on every call (no change-only dedup) so the path's SignalK
     * timestamp is refreshed at the device's contact cadence: every
     * advertisement (_propertiesChanged), every GATT value emit (emit), and
     * every no-contact health-check tick (notify/clearNoContact). _reachable
     * is retained so callers can query the most recent state.
     * @param {boolean} reachable
     */
     setReachable(reachable){
         this._reachable=reachable
         this.emit("reachable", reachable)
	 }

     clearAllPaths(){
         if (this._registeredPaths)
             this._registeredPaths.forEach(({path, id, source}) =>
                 this.updatePath(path, null, id, source)
             )
     }
    
    propertiesChanged(props){
        //implemented by subclass
    }

   /**
   * 
   */

    async emitGATT(){
        throw new Error("Subclass must implement ::emitGATT function")
    }

    getCurrentValue(tag){
        return this._currentValues[tag]
    }

    setCurrentValue(tag,value){
        this._currentValues[tag]=value
    }

    emit(tag, value){
        super.emit(tag, value)
        if (this.usingGATT() && tag!=="reachable" && tag!=="RSSI"){ 
            //GATT devices get no PropertiesChanged while connected, so a value emit is their contact heartbeat.
            //"reachable" is a status signal, not a data heartbeat: it must not
            //refresh _lastContact (that would reset the no-contact clock and
            //break detection) nor re-enter setReachable. "RSSI" is stamped by
            //_propertiesChanged when an advertisement really arrives; a
            //re-emitted cached RSSI (clearNoContact) is not contact either.
            this._lastContact=Date.now()
            this.setReachable(true)
        }
        this.setCurrentValue(tag,value)
    }

    emitData(tag, buffer, ...args){
        const md = this.getPath(tag)
        if (md && md.read)
            this.emit(tag, md.read(buffer, ...args))        
    }

    emitValuesFrom(buffer){
        Object.keys(this.getPaths())
            .forEach(
                (tag)=>this.emitData(tag,buffer)
        )
    }

  /**
   * ::reactivate()
   */
 
    async reactivate(){
        await this.stopListening()
        this.listen()
        this.currentProperties = await this.constructor.getDeviceProps(this.device)
        if (this.usingGATT()){
            try {
                await this.activateGATT(true)
            } catch (e) {
                this.setError(`GATT services unavailable for ${this.getName()}. Reason: ${e}`)
                return
            }
        }
        this.setState("ACTIVE")
        this._propertiesChanged(this.currentProperties, false)
    }

  /**
   *  Listen to sensor.
   *  ::listen() sets up listeners for property changes thru ::propertiesChanged(props)
   */


    listen(){
        try{
            this.initPropertiesChanged()       
        } catch(e){
            this.debug(e)
        }
        return this
    }

  /**
   *  Stop Listening to sensor.
   *  Implemented by subclass if additional behavior necessary (like disconnect() from device's GattServer etc.)
   * 
   *  Called automatically by Plugin::plugin.stop()
   */

    async stopListening(){
        this._stopped = true
        this._stopInterfacesAdded?.()
        this.removeAllListeners()
        this.device.removeAllListeners()
        this.device.helper.removeListeners()
 
        if (this.intervalID){
            clearInterval(this.intervalID)
        }
        if( this.usingGATT() )
            await this.deactivateGATT()
        this.setState("DORMANT")
    }
    //END Sensor listen-to-changes functions
    
    //Instance utility functions

    NaNif(v1,v2) {  return this.constructor.NaNif(v1,v2) }

    valueIfVariant(obj){
        if (obj?.constructor && obj.constructor.name=='Variant') 
            return obj.value
        else
            return obj
        
    }
    //End instance utility functions

     createPaths(config, id){
//        const source = `${this.getName()} (${id})`

		Object.keys(this.getPaths()).forEach((tag)=>{
            const pathMeta=this.getPath(tag)
            const path = config.paths[tag]
            if (path) {
                const preparedPath = this.preparePath(path)
                const metaValue = { units: pathMeta?.unit, zones:pathMeta?.zones, renderer:pathMeta?.renderer }
                // setDefaultMetadata (server plugin API) only persists fields
                // the user hasn't already set in baseDeltas.json, and is
                // idempotent across restarts -- unlike a raw handleMessage meta
                // delta, which unconditionally overwrites whatever's already
                // there. That used to mean any zones/units a user configured
                // through the server's own meta editor (or an API PUT to
                // vessels/self/<path>/meta) got wiped out again on every single
                // plugin activation, i.e. every server restart, not just a
                // fresh install. Falls back to the old behaviour on servers too
                // old to have the method.
                if (typeof this._app.setDefaultMetadata === 'function') {
                    this._app.setDefaultMetadata(preparedPath, metaValue)
                } else {
                    this._app.handleMessage(id,
                    {
                    updates:
                        [{ meta: [{path: preparedPath, value: metaValue }]}]
                    })
                }
            }
        })
	}

	 initPaths(deviceConfig, id){
        const source = this.getName()
        this._registeredPaths = []
		Object.keys(this.getPaths()).forEach((tag)=>{
            const pathMeta=this.getPath(tag)
			const path = deviceConfig.paths[tag];
			if (path) {
                let preparedPath =  this.preparePath(path)
                if (tag !== "reachable")
                    this._registeredPaths.push({ path: preparedPath, id, source })
                this.on(tag, (val)=>{
					this.updatePath(preparedPath,val, id, source)
                })
			}
		})
	}
	updatePath(path, val, id, source){

		if (val === undefined) return
		this._app.handleMessage(id, {updates: [ { $source: source, values: [ { path: path, value: val }] } ] })
  	}  

    elapsedTimeSinceLastContact(){
        if (this.device instanceof OutOfRangeDevice)
            return Infinity
        return (Date.now() - (this._lastContact ?? Date.now())) / 1000
    }

    prepareConfig(config){
        if (!config.params.sensorClass)
            config.params.sensorClass=this.constructor.name
    }

    preparePath(str) {
        const regex = /\{([^}]+)\}/g;
        let match;
        let resultString = "";
        let lastIndex = 0;
    
        while ((match = regex.exec(str)) !== null) {
        const fullMatch = match[0];
        const keyToAccess = match[1].trim();
    
        // Append the text before the current curly braces
        resultString += str.substring(lastIndex, match.index);
        lastIndex = regex.lastIndex;
    
        try {
            let evalResult = this[keyToAccess];
            if (typeof evalResult === 'function'){
                evalResult= evalResult.call(this)
            }

            resultString += evalResult !== undefined ? evalResult.replace(/\s+/g,'_') : `${keyToAccess}_value_undefined`;
        } catch (error) {
            console.error(`Error accessing key '${keyToAccess}':`, error);
            resultString += fullMatch; // Keep the original curly braces on error
        }
    }
  
    // Append any remaining text after the last curly braces
    resultString += str.substring(lastIndex);
  
    return resultString || str; // Return original string if no replacements were made
  }

  notifyUnableToCommunicate(){
        this.clearAllPaths()
    	this._app.handleMessage('bt-sensors-plugin-sk',
            {
                updates: [{
                    $source: this.getName(),
                    timestamp: (new Date()).toISOString(),
                    values: [{
                            path: `notifications.sensors.${this.macAndName()}`,
                            value: {
                            state: "warn",
                            message: `Unable to communicate with BT sensor: ${this.macAndName()}` ,
                            method: ["visual", "sound"]
                        }
                        }]
                }]
            }
        
        );
  }

  clearUnableToCommunicate(){
    	this._app.handleMessage('bt-sensors-plugin-sk', 
            {
                updates: [{
                    $source: this.getName(),
                    timestamp: (new Date()).toISOString(),
                    values: [{
                        path: `notifications.sensors.${this.macAndName()}`,
                        value: null
                    }]
                }]
            }
        
        );
  }
 notifyNoContact(){
	 	this._noContact = true
	 	this.setReachable(false)
        this.clearAllPaths()
    	this._app.handleMessage('bt-sensors-plugin-sk',
            {
                updates: [{
                    $source: this.getName(),
                    timestamp: (new Date()).toISOString(),
                    values: [{
                            path: `notifications.sensors.${this.macAndName()}`,
                            value: {
                            state: "warn",
                            message: `No contact with BT sensor ${this.macAndName()} for ${this.elapsedTimeSinceLastContact()} seconds`,
                            method: ["visual", "sound"]
                        }
                        }]
                }]
            }
        
        );
  }
   clearNoContact(){
	    this.setReachable(true)
        // Restore the RSSI path cleared by notifyNoContact(), once. Re-sending
        // the cached value on every health tick made it look live forever.
        const rssi = this.getRSSI()
        if (this._noContact && Number.isFinite(rssi))
            this.emit("RSSI", rssi)
        this._noContact = false
    	this._app.handleMessage('bt-sensors-plugin-sk',
            {
                updates: [{
                    $source: this.getName(),
                    timestamp: (new Date()).toISOString(),
                    values: [{
                            path: `notifications.sensors.${this.macAndName()}`,
                            value: {
                            state: "normal",
                            message: `Normal communication with BT sensor ${this.macAndName()}`,
                            method: []
                        }
                        }]
                }]
            }
        
        );
  }

  getBatteryStrength(){
    return this.getCurrentValue(this.constructor.batteryStrengthTag)
  }

  emitNotification(path, state, message, method = ["visual", "sound"]){
    if (!this._app) return
    const value = state == null
        ? null
        : { state, method, message: this.preparePath(message) }
    this._app.handleMessage('bt-sensors-plugin-sk', {
        updates: [{
            $source: this.getName(),
            timestamp: (new Date()).toISOString(),
            values: [{ path, value }]
        }]
    })
  }

  notificationPathFor(tag){
    const meta = this.getPath?.(tag)
    if (!meta?.default) return null
    return `notifications.${this.preparePath(meta.default)}`
  }
}

module.exports = BTSensor   
module.exports.TimeoutError = TimeoutError
module.exports.isMissingObjectError = isMissingObjectError
