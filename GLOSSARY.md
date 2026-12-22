# Ventair Ceiling Fan

Domain language for bridging Ventair Skyfan DC ceiling fans into smart-home controllers over their local Tuya network connection.

## Language

**Fan**:
A physical Ventair Skyfan DC ceiling fan on the local network.
_Avoid_: device, unit, hardware

**Datapoint**:
A numbered Tuya protocol property on a Fan (for example, power, speed, direction, mode, light power, or light brightness).
_Avoid_: register, attribute, field

**Speed Step**:
A Fan's discrete 1–5 speed scale, distinct from HomeKit or Matter percentage scales.
_Avoid_: notch, level

**Remembered Speed**:
The last non-zero Speed Step observed or commanded for a Fan, preserved across off/on cycles and restarts so turning a Fan on resumes a known speed.
_Avoid_: cached speed, default speed

**Fan Mode**:
An open operating mode reported by a Fan, such as `normal`, `sleep`, or `eco`.
_Avoid_: preset, swing mode

**Transport**:
The single-session local network connection to one Fan.
_Avoid_: socket, client, driver

**Protocol Adapter**:
A smart-home projection of a Fan's state, such as HAP or Matter.
_Avoid_: bridge, handler, service
