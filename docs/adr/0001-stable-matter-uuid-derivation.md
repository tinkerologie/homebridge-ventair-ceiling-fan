# Keep SHA-1 Matter UUID Derivation

`src/matter.ts` derives each Fan's Matter UUID with a SHA-1 hash of `matter:<deviceId>` rather than calling `api.matter.uuid.generate(...)`. We are keeping this derivation unchanged even while adopting other Homebridge 2.6 Matter APIs because changing the UUID format would silently orphan already-paired Matter accessories in Apple Home, Home Assistant, and other controllers, discarding rooms and automations.

## Consequences

- Existing Matter pairings survive upgrades across Homebridge 2.x without re-commissioning.
- Changing to `api.matter.uuid.generate(...)` requires a deliberate major-version breaking release.
