const VictronSensor = require ("./Victron/VictronSensor.js") 
const VC = require("./Victron/VictronConstants.js")
class VictronSolarCharger extends VictronSensor{

    static ImageFile="VictronSmartSolarMPPT.webp"

    initSchema() {
        super.initSchema()
        this.addDefaultParam("id")
    
        this.addMetadatum('chargeState','', 'charge state', 
            (buff)=>{
                const code = buff.readUInt8(0)
                return {
                    code: code,
                    message: VC.OperationMode.get(code)
                }
            })
        .default="electrical.solar.{id}.state"
    
        this.addMetadatum('chargerError','', 'charger error',
            (buff)=>{return this.getChargerError(buff)})
            .default="electrical.solar.{id}.error"

        this.addMetadatum('voltage','V', 'charger battery voltage', 
            (buff)=>{return this.NaNif(buff.readInt16LE(2),0x7FFF)/100})
            .default="electrical.solar.{id}.dc.voltage"

        this.addMetadatum('current','A','charger battery current', 
            (buff)=>{return this.NaNif(buff.readInt16LE(4),0x7FFF)/10})
            .default="electrical.solar.{id}.dc.current"

        this.addMetadatum('outputPower','W', 'charger battery power',
            (buff)=>{return (this.NaNif(buff.readInt16LE(2),0x7FFF)/100)
                          * (this.NaNif(buff.readInt16LE(4),0x7FFF)/10)})
            .default="electrical.solar.{id}.dc.power"

        const yieldMd = this.addMetadatum('yield','J', 'yield today in joules',
            (buff)=>{return this.NaNif(buff.readUInt16LE(6),0xFFFF)*36000}) // 0.01 kWh units, 1 unit = 36000 J
        yieldMd.default="electrical.solar.{id}.yieldToday"
        yieldMd.legacyUnit="Wh"

        this.addMetadatum('solarPower','W', 'solar power', 
            (buff)=>{return this.NaNif(buff.readUInt16LE(8),0xFFFF)})   
            .default="electrical.solar.{id}.panelPower" 
       
        this.addMetadatum('externalDeviceLoad','A', 'external device load', 
            (buff)=>{return this.NaNif(buff.readUInt16LE(10)&0x1FF,0x1FF)/10})
            .default="electrical.solar.{id}.loadCurrent" 
  
        // Load terminals share the battery bus, so battery voltage is the factor.
        this.addMetadatum('loadPower','W', 'load output power',
            (buff)=>{return (this.NaNif(buff.readInt16LE(2),0x7FFF)/100)
                          * (this.NaNif(buff.readUInt16LE(10)&0x1FF,0x1FF)/10)})
            .default="electrical.solar.{id}.loadPower"

    }

}
module.exports=VictronSolarCharger 