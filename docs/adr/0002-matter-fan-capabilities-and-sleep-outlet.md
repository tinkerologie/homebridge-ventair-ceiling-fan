# Matter Fan Capabilities and Sleep Outlet Part

Each Fan is exposed over Matter as a plain `Fan` (`FanDevice`) carrying `fanControl` (`fanMode`, `fanModeSequence: OffLowMedHigh`, `percentSetting`, `percentCurrent`) plus a synced `onOff` cluster, with the optional Sleep mode exposed as a composed `OnOffOutlet` (`OnOffPlugInUnitDevice`) part.

## Considered Options

- **`OnOffSwitch` for Sleep**: Rejected because per the Matter specification and Homebridge 2.6 (`deviceTypes.spec.ts`), `OnOffLightSwitchDevice` only defines `OnOff` as a client cluster, whereas `OnOffOutlet` carries the native `onOff` server cluster and matches Home Assistant's `MatterPlug` switch schema directly.
- **`FanControl.Wind` for Sleep, `AirflowDirection` for reverse, and `MultiSpeed` for 5 discrete steps**: Rejected for Homebridge 2.6 because `HomebridgeFanControlServer` only wires `fanMode` and `percentSetting` change handlers (not `speedSetting`, `airflowDirection`, or `windSetting`). Advertising those features before Homebridge core handles them would expose controls controllers can write to with no effect.
- **Dropping `onOff` from `Fan`**: Rejected to avoid regressing controllers that expect On/Off on the Fan endpoint; `onOff` and `fanControl` must always be pushed together on power changes because Home Assistant's `MatterFan` treats `OnOff === false` as mains-off even when `FanControl` reports a non-zero speed.

## Consequences

- Rotation direction remains HAP-only until Homebridge core adds an `airflowDirection` handler on `HomebridgeFanControlServer`.
- Switching Sleep from `OnOffSwitch` to `OnOffOutlet` changes the composed part shape (`sameShape === false` in Homebridge 2.6), causing Homebridge to re-register that accessory cleanly on upgrade; existing Matter controllers may need the Sleep tile reassigned to its room/automations.
