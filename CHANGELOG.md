# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.3.0] - 2026-12-22

### Added

- Custom UI Advanced settings now expose the optional Tuya protocol version selector (`Auto`, `3.1`–`3.5`) alongside Pinned IP, closing schema drift with `config.schema.json` and `DeviceSchema` (#81).
- Independent Homebridge 2.6 HAP and Matter bridged transport gating (`isHapEnabled`, `isHapExternalsOnly`, `isMatterEnabled`, and `isMatterExternalsOnly`, guarded with optional chaining for Homebridge 1.8–2.4 compatibility), enabling Matter-only bridges (such as dedicated Home Assistant child bridges) without creating unused HAP accessories, skipping Tuya LAN sessions with a single warning when neither transport publishes bridged accessories, and seeding Remembered Speed from the cached Matter `fanControl.percentSetting` in Matter-only mode (#77).

### Changed

- Extracted the custom Homebridge UI client script from `homebridge-ui/public/index.html` into a zero-build browser ESM module (`homebridge-ui/public/app.js`) linted by ESLint with browser globals and imported directly in Vitest (removing the brace-slicing `new Function` test harness and `setBusy.depth` workaround), exposed an injectable `registerRoutes(server, deps)` seam on `homebridge-ui/server.js` reusing canonical `DEVICE_ID_RE` validation for `/keys`, and aligned `homebridge-ui/server.d.ts` with actual return shapes (#81).
- Deepened `MatterFanBridge` for Homebridge 2.6 and multi-controller Matter ecosystems (Home Assistant, Apple Home, Amazon Alexa, Google Home, and Samsung SmartThings): removed shallow `MatterFanCallbacks`, `noopCallbacks`, and standalone `buildMatterAccessory` exports; centralized capability and enum resolution; filtered Matter state pushes to only clusters affected by each `FanState` patch (skipping HAP-only rotation direction updates, eliminating duplicate multi-push bursts per command including confirmed-write echoes, and always pushing Fan `onOff` and `fanControl` together on power or Speed Step changes); performed `moveToLevelWithOnOff` brightness + power-on atomically via `FanStateManager.setLight()` (turning off at minimum level); and mapped disconnected/failed Matter commands to Homebridge `api.matter.status` protocol errors (`InvalidInState` when disconnected, `Failure` on write errors, with safe fallback when `api.matter.status` is absent) while preserving the existing SHA-1 `matterUuid()` derivation unchanged (#78).
- **Breaking (Matter Sleep tile):** Switched the optional Matter Sleep composed part from `OnOffSwitch` (client-cluster light switch) to `OnOffOutlet` (controllable outlet with a native `OnOff` server cluster) for Matter specification compliance and Home Assistant / multi-controller compatibility. Homebridge 2.6 automatically re-registers the changed part shape on upgrade; existing Matter controllers may need the Sleep tile reassigned to its room or automations (#78).
- Consolidated shared domain rules and helpers: atomic platform config parsing (`parsePlatformConfig`) exporting the canonical `DEVICE_ID_RE` reused by `TuyaCloud`, exported `PERCENT_PER_STEP` and defaulted datapoint brightness-scale options in `src/dps.ts`, centralized `DEVICE_MANUFACTURER`/`DEVICE_MODEL` metadata in `src/settings.ts` for both HAP and Matter adapters, shared `sanitizeLogLabel` across platform, `FanStateManager`, `MatterFanBridge`, and `TuyapiDevice`, unified HAP/Matter stale-accessory diffing, and tightened `FanStateManager` method signatures (#79).
- Made `FanStateManager` the single owner of each fan's Tuya transport startup (`start`) and shutdown (`stop`, including listener detachment), removing direct transport coupling and deferred microtask startup from `CeilingFanAccessory` and removing the microtask yield workaround from `FanStateManager.setPower` (#77).
- Upgraded the development and typecheck baseline to Homebridge 2.6 while preserving Homebridge 1.8.x and 2.x runtime compatibility, ensured the plugin entrypoint uses type-only Homebridge imports with zero runtime package imports at startup, and removed the `FakeTuyaDevice` test double from the published package output (#76).

### Documentation

- Added a **Home Assistant & Multi-Controller Matter** commissioning guide to `README.md` covering Home Assistant, Apple Home, Amazon Alexa, Google Home, and Samsung SmartThings, multi-admin sharing, entity mappings, `OnOffOutlet` Sleep exposure, and the single-LAN-session warning against running `tuya-local` simultaneously (#78).

### Fixed

- Hardened dual-transport and custom UI edge cases: re-applied still-owned unnotified keys in `FanStateManager` when a non-matching inbound datapoint arrives before a readback-confirmed write resolves (preventing HAP/Matter state divergence), detached `CeilingFanAccessory` listeners on failed HAP registration and bridge shutdown, validated UDP broadcast `ip`/`version` and `/discover` array responses before persisting discovered fans in the custom UI, and ignored non-finite Matter `percentSetting`/`level` inputs (#75).
- Custom UI now validates pinned IPv4 addresses strictly before saving (blocking invalid values with inline accessible error feedback and a toast while allowing empty input to clear back to auto-discovery) and corrects the empty-state copy so it no longer claims a manual-add form exists below (#81).
- Isolated Matter registration failures from HAP so a transient Matter registration error never disconnects or disables an active HAP fan, attached `MatterFanBridge` state subscriptions only after Matter registration resolves (detaching cleanly on shutdown), and recorded newly registered HAP accessories in the platform cache map (#77).
- Preserved user-applied `ConfiguredName` values in Apple Home across Homebridge restarts by seeding `ConfiguredName` only when absent or blank (#77).

## [2.2.0] - 2026-12-01

### Added

- Node.js 26 support (`engines.node` updated to `^22.12.0 || ^24.0.0 || ^26.0.0` and CI matrix expanded to test Node 22, 24, and 26), resolving compatibility warnings on Homebridge installations running Node.js v26 (#56).

### Fixed

- Cleanly disconnect all active Tuya LAN transports when Homebridge emits `shutdown`, and disconnect a transport if per-device setup fails partway through, releasing each fan's single LAN session immediately on bridge restarts (#56).
- Remove any cached `Lightbulb` service when `hasLight` is turned off in config, matching the cleanup behaviour of `exposeModeSwitches` (#56).
- Use patched `minimatch` and `glob` tooling and enforce aggregate CI validation.

### Security

- Cap `TuyaCloud` HTTP response buffering at 1 MiB to prevent unbounded memory growth from malformed or hostile responses (#56).
- Harden UDP broadcast decoding (`decodeBroadcast`) to require non-empty string `gwId` and `ip` fields, reject empty device IDs in the custom UI `/keys` endpoint, and align `config.schema.json` device ID validation (`minLength`, `maxLength`, `pattern`) with `DeviceSchema` (#56).

### Changed

- Pull requests get path labels and at most one type label, `bug` or `enhancement`, from the shared tinkerologie PR labeler. Dependabot pull requests whose largest update is a patch or minor version merge automatically once the checks and commit statuses on their head commit have finished without a failure (a Codecov check that is still pending is not waited for; a Codecov failure blocks); majors, and pull requests with open review threads, stay for review.
- Releases are split into two jobs. A read-only Package job installs dependencies, runs lint, the build and the tests, and packs the tarball; a separate Publish job, the only one with write access and an npm OIDC identity, publishes that tarball with lifecycle scripts disabled and creates the GitHub release. Dependency install scripts and the project's own build and test code therefore never run with publishing credentials, and the Publish job installs nothing (it checks that Node 24's bundled npm supports trusted publishing instead of upgrading npm). The Publish job checks npm again before publishing: a re-run after a partial failure skips the publish when npm already has that run's exact tarball and still creates the release; publishing runs one at a time, so a racing run that finds a different package on npm fails instead of publishing twice; and the tarball is kept for 7 days for such re-runs. A version that was tagged but never reached npm is no longer silently skipped: re-running the workflow run of the tagged commit publishes it (so npm provenance names the commit that built it), and a run of any other commit fails with those instructions. npm lookups fail on registry errors instead of treating them as "not published", and when a re-run or racing run finds the version already on npm at publish time, it is accepted only if npm holds that run's exact tarball.
- Dependabot no longer opens `@types/node` major updates, and `@types/node` now tracks Node 22, the oldest supported runtime, so the compiler rejects APIs Node 22 does not have.
- Release workflows hardened (least-privilege job permissions, no expressions in shell scripts, no persisted checkout credentials, no dependency caches); scheduled workflows run on Australia/Brisbane time. LICENSE now contains the complete Apache License 2.0 text.
- Tinkerologie-Bot governance report updated to v1.4.3: an older run can no longer post a stale report after a newer run passed. Workflow formatting tidied.
- Repository standardised to the tinkerologie layout (STANDARDS.md in tinkerologie/.github): workflows renamed to the standard set (CI, Validate, Release, PR Governance, ...), every action pinned to a commit SHA, shared Dependabot, `.editorconfig`, `.gitattributes` and `CODEOWNERS` files, and organization-wide labels and community files.
- Tinkerologie-Bot's comment is now a readable "Pull request checklist": each problem is a numbered heading with plain-English guidance and its items listed underneath, and report updates for a pull request are serialised, so an older run can never overwrite a newer one.
- Contribution governance: issues without a `bug` or `enhancement` label are labeled automatically when their type can be determined (issues labeled `question`, `duplicate`, `invalid`, `wontfix`, or `no-type` are skipped), so CodeRabbit can plan them. Pull requests that conflict with the default branch are labeled, and their authors are notified in a comment. Stale issues and pull requests are labeled after 14 days without activity and closed 30 days later. PR governance now re-validates a human-authored, non-draft PR when a bot such as CodeRabbit edits its description, instead of skipping the check and reporting a pass, only maintainers with write access may use `None` instead of linking an issue, and a link to an issue that does not exist now fails the check.
- Tinkerologie-Bot now posts one comment on pull requests that fail PR governance, listing every problem to fix, and updates it once they are fixed. PR governance runs from the default branch's workflow (`pull_request_target`), so a pull request cannot change its own check.
- Update repository URLs and documentation references to tinkerologie organization.

## [2.1.1] - 2026-09-24

### Fixed

- Fans now remember their last non-zero speed step across off/on cycles and Homebridge
  restarts (`accessory.context.lastSpeedStep`), wait for the bounded initial refresh before
  selecting a speed on first activation, and report the remembered speed percentage in
  HomeKit's `RotationSpeed` while the fan is off (`Active=0`) so the Apple Home app does not
  send `100%` when turning the fan on (#18).

## [2.1.0] - 2026-09-24

### Added

- Matter support on Homebridge 2.x bridges (`supports-matter`). When Matter is enabled on
  the Homebridge bridge or child bridge (`api.isMatterEnabled()`), each configured fan is
  registered via `api.matter` as a Matter `Fan` device alongside its HomeKit accessory,
  with composed child endpoints for the optional `DimmableLight` (`hasLight`) and `Sleep`
  `OnOffSwitch` (`exposeModeSwitches`). No separate plugin-level Matter toggle is needed.
- Extracted `FanStateManager` (`src/state.ts`) as the single source of truth for `FanState`,
  per-key optimistic-write versioning, `lastConfirmed` device state, and version-gated
  rollback. Both `CeilingFanAccessory` (HAP) and `MatterFanBridge` (Matter) consume the
  same `FanStateManager` instance per fan — the plugin deliberately does **not** maintain a
  second optimistic-state path, preventing the HAP/Matter state-divergence defects that led
  to the earlier 2.0.0 removal.

## [2.0.1] - 2026-07-29

### Fixed

- Scanning the network no longer marks working fans as **Not found on network**. A scan
  that finds nothing cannot tell "no fan is online" apart from "the broadcasts never
  reached Homebridge" — with Docker bridging, AP client isolation or a VLAN that drops
  broadcasts, every configured fan was flagged while all of them were reachable and
  controllable. A scan that finds some fans but misses one still warns about that fan.
- The scan result now says explicitly when nothing was found and that fan status was left
  unchanged, so a green badge beside "Found 0" cannot be read as "this fan answered".
- The firmware revision reported to HomeKit is read from `package.json` instead of a
  hardcoded string, which had been left at 2.0.0.

### Changed

- Update repository URLs and documentation references to tinkerologie organization.

- Log messages from the Tuya transport identify a fan by its configured name instead of
  its device id. The full id identifies real hardware and appeared in every warning, so
  pasting a log into a bug report published it. An id suffix alone would not have been
  safe either: ids from one production batch differ only in their final characters.
- **Known limitation:** running Homebridge with `DEBUG=TuyAPI` makes the `tuyapi`
  dependency print its own payloads — device ids, IPs, and on protocol 3.4/3.5 the
  negotiated session key. That output bypasses this plugin entirely, so treat a
  `DEBUG=TuyAPI` log as secret rather than redacting ids out of it.

### Documentation

- Corrected the claim, repeated in `CLAUDE.md`, `src/dps.ts`, `src/accessory.ts` and in
  the 2.0.0 entry below, that the fan has only `Normal` and `Sleep`. A fan driven from the
  Smart Life app reported a third mode, `eco`. The earlier write probe showed only that
  `nature`/`smart` are not writable over the LAN — not that the mode set is closed.
  Whether `Eco` can be written over the LAN is still untested, because a fan accepts one
  LAN session at a time and the plugin holds it. Inbound `eco` is preserved correctly and
  needed no code change; HomeKit cannot currently display or restore it.

## [2.0.0] - 2026-07-29

### Removed

- **BREAKING:** Matter support. It was opt-in and Homebridge's own Matter support is
  still beta; the fans are exposed through HomeKit normally. Removing it also deleted a
  second optimistic-state implementation that had to be kept in lockstep with the
  HomeKit one, which was the source of several state-divergence defects.
- **BREAKING:** `SwingMode` no longer carries the fan mode. Only `Normal` and `Sleep` are
  written by this plugin — Tuya's published `nature`/`smart` values land on `Sleep` — and
  there is no manual mode for `TargetFanState` to represent. Neither characteristic is
  used any more.
  **Any automation built on the fan's swing control will need rebuilding.**
  **Correction (2.0.1):** this entry originally said only `Normal` and `Sleep` are
  *reachable on the real hardware*. That was wrong — a fan reported a third mode, `eco`.
  See the 2.0.1 Documentation note above.
- `dist/` is no longer committed to the repository; it is built on demand.

### Added

- Automatic device discovery over the local network. The plugin resolves each fan's IP
  address and protocol version at runtime, so only id, key and name need configuring.
- Custom settings UI: scan the network for fans, then fetch their local keys from your
  Tuya IoT account, instead of typing every field by hand.
- Config is now validated with Zod. Invalid device entries are reported with an actionable
  message and skipped, so one mistyped key no longer prevents the whole platform loading.
- Optional `Sleep` switch per fan (`exposeModeSwitches`): on writes `Sleep`, off writes
  `Normal`.
- Vitest test suite and GitHub Actions CI across Node 22 and 24.

### Changed

- Update repository URLs and documentation references to tinkerologie organization.

- **BREAKING:** Migrated to ESM. Homebridge v2 is ESM-only, and the previous CommonJS build
  could not load on it at all.
- **BREAKING:** Node.js 18 and 20 are no longer supported. Requires Node 22.10+ or 24.
- **BREAKING:** `hasLight` is no longer required and now defaults to `false`. No Skyfan DC
  unit tested during this work had a light.
- Minimum Homebridge version raised to 1.8.0; Homebridge 2.x supported.
- `ip` is now optional — leave it blank to have the fan discovered automatically.
- Consolidated the datapoint mapping and speed conversion into a single pure module. It
  previously existed in three places that had to be kept in sync by hand.
- Corrected the datapoint map against live hardware: the countdown timer is datapoint 22,
  not 2. The fan mode datapoint reports `Normal`, a value absent from Tuya's published
  specification.
- Device writes go out as a sequence of single-datapoint calls. An earlier draft batched
  them into one multi-datapoint call, but that was reverted after live hardware showed
  this firmware silently ignores batched writes.
- `tuyapi` is now confined behind an internal interface so it can be replaced without
  touching the rest of the plugin.
- `Categories` is read from `api.hap` rather than imported as a value from `homebridge`,
  avoiding the CommonJS/ESM dual-package hazard.
- Replaced the deprecated `Logger` type with `Logging`.

### Fixed

- Writes are confirmed from the fan's own state push rather than a polled readback. Both
  the per-datapoint and full-schema queries keep reporting a datapoint's previous value
  for seconds after a write, so every successful write was reported to HomeKit as a
  communication failure. Verified on eight fans: zero write failures where the previous
  build failed every write.
- A device whose config entry fails validation is no longer unregistered from HomeKit.
  A mistyped key removed the accessory along with its room, scenes and automations.
- Device IDs are no longer required to be hexadecimal. Real Tuya IDs are alphanumeric,
  and affected fans were silently dropped at startup.
- Duplicate device IDs in config are rejected instead of producing duplicate accessories.
- A protocol version discovered over UDP is now used. A 3.4/3.5 fan was constructed as
  3.3 and could never connect.
- A UDP socket error during discovery can no longer crash Homebridge.
- `disconnect()` settles pending writes instead of leaving callers awaiting forever.

- Fixed a reconnect storm. The `error` and `disconnected` handlers both called `connect()`
  with no in-flight guard and no backoff, so a single failure could spawn overlapping retry
  loops. Retries are now serialised with exponential backoff and jitter, capped at 60s.
- Accessories removed from the config are now unregistered. Previously they stayed
  registered forever, leaving dead tiles in the Home app.
- Offline fans no longer report stale state. HomeKit now shows "No Response" when the
  plugin cannot reach a device, instead of continuing to display the last known values.
- A missing speed datapoint is treated as unknown rather than zero. Some fans omit it
  entirely, and the old behaviour reported a running fan as stopped.
- The fan and light services no longer share a name, which caused HomeKit name warnings.
- Per-datapoint updates now log at debug level instead of info.

### Security

- Tuya cloud credentials entered in the settings UI are used for a single request and are
  never written to `config.json`. An access secret controls the entire Tuya account, and
  config files are routinely shared in bug reports.

### Known limitations

- Light support is **untested**. No fan available during this work had a light, so the
  brightness scale in particular is unverified.
