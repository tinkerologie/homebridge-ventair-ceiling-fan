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

On Homebridge 2.x, when Matter is enabled on the main Homebridge bridge or on this plugin's child bridge, each configured fan is registered over Matter alongside HomeKit using a single shared state manager. On Homebridge 2.6+, you can also run a **Matter-only child bridge** (with HAP disabled) if you only want to expose your fans over Matter.

- **How to enable:** Enable Matter on the Homebridge bridge or child bridge settings in the Homebridge UI, then pair the Matter bridge with your Matter controller (Apple Home, Home Assistant, Google Home, Amazon Alexa, or Samsung SmartThings) using its separate Matter setup code / QR code.
- **No plugin configuration needed:** No per-device Matter toggle is required in the plugin config — Matter exposure follows the Homebridge bridge's Matter setting automatically.
- **Device type mappings:**
  - Fan → Matter `Fan` (`FanControl` + synchronized `OnOff` clusters, mapping the 5 speed steps to 20/40/60/80/100% and `Off`/`Low`/`Medium`/`High` fan modes)
  - Optional Light (`hasLight`) → Composed Matter `DimmableLight` child endpoint (`OnOff` + `LevelControl` clusters)
  - Optional Sleep toggle (`exposeModeSwitches`) → Composed Matter `OnOffOutlet` child endpoint (native `OnOff` server cluster; on writes `Sleep`, off writes `Normal`)
- **Known Matter limitations:**
  - **Rotation direction:** Homebridge's `FanControl` server does not expose a forward/reverse rotation direction handler yet, so direction remains HomeKit-only.
  - **Sleep toggle and `eco` mode:** As in HomeKit, the optional Sleep toggle covers `Sleep` and `Normal` only; a fan placed into `eco` mode from the Smart Life app shows Sleep off, and toggling it off writes `Normal`.
  - **Light brightness:** Light support and its brightness scale remain [untested on hardware](#light-support); brightness values (0–100%) are mapped linearly to Matter's `LevelControl` lighting range (1–254).

### Home Assistant & Multi-Controller Matter

Because Homebridge exposes each fan as a standard Matter bridged accessory, you can control the same fans simultaneously from **Home Assistant**, **Apple Home**, **Amazon Alexa**, **Google Home**, and **Samsung SmartThings** using Matter multi-admin:

1. **Enable Matter in Homebridge:** Turn on Matter on your main Homebridge bridge or create a dedicated child bridge for `homebridge-ventair-ceiling-fan` (on Homebridge 2.6+, you can disable HAP on that child bridge to run Matter-only for Home Assistant).
2. **Commission into your first controller:** Copy the Matter setup code or scan the QR code shown in the Homebridge UI from your primary controller:
   - **Home Assistant:** Go to **Settings → Devices & services → Add integration → Add Matter device**, choose **No, it's new** (or **Yes. It's already in use** when sharing from another controller), and enter the setup code.
   - **Apple Home / Google Home / Amazon Alexa / Samsung SmartThings:** Add a Matter accessory in the app and scan or paste the setup code.
3. **Share with additional controllers (Multi-Admin):** Once commissioned into one controller, use that controller's **Turn On Pairing Mode / Share Device** action (or Homebridge's Matter pairing window) to generate a temporary setup code and commission the bridge into any additional controllers. All paired controllers stay synchronized in real time through the plugin's single shared state manager.
4. **Entity mappings across controllers:**
   - **Home Assistant:** Each fan appears as a native `fan.*` entity (power, 20–100% speed percentage, and `Low`/`Medium`/`High` modes; `OnOff` and `FanControl` stay synchronized so Home Assistant never reports a running fan as mains-off), an optional `light.*` dimmable entity (`hasLight`), and an optional `switch.*` entity for Sleep (`exposeModeSwitches`, exposed via `OnOffOutlet`).
   - **Apple Home, Amazon Alexa, Google Home, and SmartThings:** Each fan appears as a fan control with power, speed percentage, and `Off`/`Low`/`Medium`/`High` presets, plus optional dimmable light and Sleep outlet/switch controls when enabled.

> **Do not run `tuya-local` / `localtuya` alongside this plugin.** Ventair Skyfan DC fans accept only **one local Tuya LAN session at a time**. Running Home Assistant's `tuya-local`, `localtuya`, or another local Tuya plugin against the same fans will fight Homebridge for the socket and cause intermittent disconnects. Instead, let Homebridge own the single local Tuya connection and bridge the fans into Home Assistant (and any other controllers) over Matter.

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
