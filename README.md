# Ventair Skyfan DC

<!-- BADGES:START -->
[![npm](https://img.shields.io/npm/v/homebridge-ventair-ceiling-fan/latest?label=latest)](https://www.npmjs.com/package/homebridge-ventair-ceiling-fan)
[![GitHub release](https://img.shields.io/github/v/release/tinkerologie/homebridge-ventair-ceiling-fan.svg)](https://github.com/tinkerologie/homebridge-ventair-ceiling-fan/releases)
[![npm](https://img.shields.io/npm/dt/homebridge-ventair-ceiling-fan)](https://www.npmjs.com/package/homebridge-ventair-ceiling-fan)
[![License](https://img.shields.io/github/license/tinkerologie/homebridge-ventair-ceiling-fan)](./LICENSE)
<!-- BADGES:END -->

![Skyfan DC](readme/ceiling-fan.jpg)

Control Ventair Skyfan DC ceiling fans from HomeKit, over your local network.

- On/off, speed (5 steps) and rotation direction — remembers the last speed step across off/on cycles and Homebridge restarts, and shows it in HomeKit while the fan is off
- Optional Sleep switch
- Light on/off and brightness ([untested](#light-support))

> Unofficial plugin — not affiliated with or endorsed by Ventair. Built against the
> device's local Tuya protocol.

## Requirements

| | |
| --- | --- |
| Homebridge | 1.8.0 or later (2.x recommended) |
| Node.js | `^22.12.0 \|\| ^24.0.0 \|\| ^26.0.0` |

## Installation

In the Homebridge UI, search Plugins for `homebridge-ventair-ceiling-fan`, install it, then
open the plugin settings.

## Configuration

Every configured fan is listed in the plugin settings — there is no need to edit
`config.json`. From there you can scan the network for fans, paste a local key directly, or
fetch keys from Tuya Cloud with your Access ID and Secret. Cloud credentials are used for
that one request and are **never written to your config**.

Leave **IP** blank unless you need to pin it: fans are discovered automatically, so one that
moves to a new DHCP address keeps working.

To find a device ID and local key by hand, see
[tinytuya's setup wizard](https://github.com/jasonacox/tinytuya/tree/master#setup-wizard---getting-local-keys).

> **One connection per fan.** These devices accept a single local connection at a time. If
> Home Assistant, `tuya-local` or another plugin is connected to a fan, this plugin cannot
> also control it — and vice versa.

## Matter support

On Homebridge 2.x, when Matter is enabled on the main Homebridge bridge or on this plugin's child bridge, each configured fan is registered over Matter alongside HomeKit using a single shared state manager.

- **How to enable:** Enable Matter on the Homebridge bridge or child bridge settings in the Homebridge UI, then pair the Matter bridge with your Matter controller (Apple Home, Google Home, Amazon Alexa, SmartThings, or Home Assistant) using its separate Matter setup code / QR code.
- **No plugin configuration needed:** No per-device Matter toggle is required in the plugin config — Matter exposure follows the Homebridge bridge's Matter setting automatically.
- **Device type mappings:**
  - Fan → Matter `Fan` (`FanControl` + `OnOff` clusters, mapping the 5 speed steps to 20/40/60/80/100% and `Off`/`Low`/`Medium`/`High` fan modes)
  - Optional Light (`hasLight`) → Composed Matter `DimmableLight` child endpoint (`OnOff` + `LevelControl` clusters)
  - Optional Sleep switch (`exposeModeSwitches`) → Composed Matter `OnOffSwitch` child endpoint (`OnOff` cluster; on writes `Sleep`, off writes `Normal`)
- **Known Matter limitations:**
  - **Rotation direction:** Matter's `FanControl` cluster as exposed by Homebridge does not carry a forward/reverse rotation direction attribute, so direction remains HomeKit-only.
  - **Sleep switch and `eco` mode:** As in HomeKit, the optional mode switch covers `Sleep` and `Normal` only; a fan placed into `eco` mode from the Smart Life app shows the Sleep switch off, and toggling it off writes `Normal`.
  - **Light brightness:** Light support and its brightness scale remain [untested on hardware](#light-support); brightness values (0–100%) are mapped linearly to Matter's `LevelControl` lighting range (1–254).

## Light support

`hasLight` is implemented but **untested**: no unit available during development had a
light, so the brightness scale is unverified (some Tuya dimmers report 0–100, others
0–1000). If you have a light-equipped Skyfan, please
[open an issue](https://github.com/tinkerologie/homebridge-ventair-ceiling-fan/issues).

## Upgrading from 1.x

**Breaking:** the fan mode is no longer exposed through `SwingMode`. Only `Normal` and
`Sleep` are reachable over the local protocol, and `SwingMode` means oscillation — so it was
both wrong and lossy. Mode is now an optional Sleep switch (`exposeModeSwitches`), so
**automations built on the swing control need rebuilding**.

Node 18 and 20 are no longer supported, and `hasLight` now defaults to `false`.

See [CHANGELOG.md](CHANGELOG.md) for the full list.

## Contributing

```bash
npm run lint    # eslint + typecheck
npm test        # vitest
npm run build
```

To release: bump `version` in `package.json`, add a matching `## [x.y.z]` section to
`CHANGELOG.md`, and push to `main`.

## Thanks

[tuyapi](https://github.com/codetheweb/tuyapi) · [@marsuboss](https://github.com/marsuboss)
