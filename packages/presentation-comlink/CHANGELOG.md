# Changelog

## 2.2.6

### Patch Changes

- [#174](https://github.com/sanity-io/comlink/pull/174) [`3fe9ed0`](https://github.com/sanity-io/comlink/commit/3fe9ed0b1e590c467be6295db5c29596c1d97db8) Thanks [@stipsan](https://github.com/stipsan)! - Fix the compatibility actors erasing the channel id of messages when several listeners share a window, which kept peers with reliable delivery from delivering and acknowledging them, including those of channels that don't use the compatibility actors.
- Updated dependencies [[`3fe9ed0`](https://github.com/sanity-io/comlink/commit/3fe9ed0b1e590c467be6295db5c29596c1d97db8), [`3fe9ed0`](https://github.com/sanity-io/comlink/commit/3fe9ed0b1e590c467be6295db5c29596c1d97db8), [`3fe9ed0`](https://github.com/sanity-io/comlink/commit/3fe9ed0b1e590c467be6295db5c29596c1d97db8)]:
  - @sanity/comlink@4.1.2

## 2.2.5

### Patch Changes

- [#124](https://github.com/sanity-io/comlink/pull/124) [`1f4190b`](https://github.com/sanity-io/comlink/commit/1f4190b8a8e629dad5fe87d36a910a5dfa67fa52) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update dependency xstate to ^5.33.5
- Updated dependencies [[`8d8c3fc`](https://github.com/sanity-io/comlink/commit/8d8c3fc4a3aad8e3feee802ad1252e843ae8cc80), [`1f4190b`](https://github.com/sanity-io/comlink/commit/1f4190b8a8e629dad5fe87d36a910a5dfa67fa52), [`faefcdc`](https://github.com/sanity-io/comlink/commit/faefcdca80160cb4ef089fd8dc5336dd95f06e3c), [`4020993`](https://github.com/sanity-io/comlink/commit/4020993928cf3b7fd83261ff6dbfa0a106fe920d), [`1f4190b`](https://github.com/sanity-io/comlink/commit/1f4190b8a8e629dad5fe87d36a910a5dfa67fa52)]:
  - @sanity/comlink@4.1.1

## 2.2.4

### Patch Changes

- [#120](https://github.com/sanity-io/comlink/pull/120) [`08bac24`](https://github.com/sanity-io/comlink/commit/08bac2439e8e8a0b6552dabca91dfd28e14d67cb) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update dependency @sanity/visual-editing-types to ^2.1.1

- [#136](https://github.com/sanity-io/comlink/pull/136) [`75bf704`](https://github.com/sanity-io/comlink/commit/75bf7044c36a410f8fd7379cf75f18449c8d456a) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update dependency @sanity/client to ^7.28.0
- Updated dependencies [[`f33ac7a`](https://github.com/sanity-io/comlink/commit/f33ac7ae62c61261d245ed142df993af8aa09cfe)]:
  - @sanity/comlink@4.1.0

## 2.2.3

### Patch Changes

- [#117](https://github.com/sanity-io/comlink/pull/117) [`279f0ac`](https://github.com/sanity-io/comlink/commit/279f0ac8476d40a2f450f1e5c9642eba9df93718) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update dependency @sanity/visual-editing-types to ^2.0.13

## 2.2.2

### Patch Changes

- [#91](https://github.com/sanity-io/comlink/pull/91) [`f52da8e`](https://github.com/sanity-io/comlink/commit/f52da8e97ddfc4d1c521f8279e1a139b26416528) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update dependency @sanity/client to ^7.26.2

- [#93](https://github.com/sanity-io/comlink/pull/93) [`5674597`](https://github.com/sanity-io/comlink/commit/5674597094048abb03c0d487e6f168cb4c339841) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update xstate monorepo

- [#99](https://github.com/sanity-io/comlink/pull/99) [`c5186a2`](https://github.com/sanity-io/comlink/commit/c5186a27c4fa9b380a9ea01370a56412cd5b8a0f) Thanks [@squiggler-app](https://github.com/apps/squiggler-app)! - fix(deps): update dependency @sanity/visual-editing-types to v2

- [#104](https://github.com/sanity-io/comlink/pull/104) [`12ed58a`](https://github.com/sanity-io/comlink/commit/12ed58aad3be7682109f60fee25e77b78ab6ae34) Thanks [@stipsan](https://github.com/stipsan)! - Remove explicit `browserslist` config and `@sanity/browserslist-config` dependency. Builds fall back to the same defaults from `@sanity/pkg-utils` with identical output.

- Updated dependencies [[`ab075a0`](https://github.com/sanity-io/comlink/commit/ab075a09212bd96357ebc80cf507352b3bc95ecf), [`5674597`](https://github.com/sanity-io/comlink/commit/5674597094048abb03c0d487e6f168cb4c339841), [`12ed58a`](https://github.com/sanity-io/comlink/commit/12ed58aad3be7682109f60fee25e77b78ab6ae34)]:
  - @sanity/comlink@4.0.3

## 2.2.1

### Patch Changes

- Updated dependencies [[`9367266`](https://github.com/sanity-io/comlink/commit/93672669eb0a68db64e6f6fb2c7bed3868afde54)]:
  - @sanity/comlink@4.0.2

## 2.2.0

### Minor Changes

- [#71](https://github.com/sanity-io/comlink/pull/71) [`8655dd1`](https://github.com/sanity-io/comlink/commit/8655dd1e0b10049e72c54f9b8ebfc5fead07061e) Thanks [@pedrobonamin](https://github.com/pedrobonamin)! - Add optional `variant` protocol fields for editing variants

  Every message that carries a `perspective` now also accepts an optional `variant?: string` (the bare variant id, `undefined` when no variant is selected): `presentation/perspective`, `visual-editing/documents`, the `visual-editing/fetch-perspective` response, `loader/perspective`, `loader/query-change`, `loader/query-listen`, `loader/documents` and `preview-kit/documents`. The `visual-editing/fetch-perspective` request data also accepts an optional `handlesVariantChange?: boolean` capability flag, signaling that `<VisualEditing>` handles variant changes without a full page reload. All new fields are optional, so the protocol stays backward and forward compatible.

## 2.1.0

### Minor Changes

- [`2dd0e68`](https://github.com/sanity-io/comlink/commit/2dd0e686c85c56018d44da046993b83dd5022244) Thanks [@stipsan](https://github.com/stipsan)! - Support signaling that `<VisualEditing>` handles perspective changes without a full page reload

## 2.0.2

### Patch Changes

- [`9d7899b`](https://github.com/sanity-io/comlink/commit/9d7899b2628764790b165d3fab24d92c713a8346) Thanks [@stipsan](https://github.com/stipsan)! - Deprecate `history` events with `source: 'mutation'`

- [`7fa1edf`](https://github.com/sanity-io/comlink/commit/7fa1edfeb25477ca5f730f5496610d1fe85444a4) Thanks [@stipsan](https://github.com/stipsan)! - Deprecate the `livePreviewEnabled` property

## 2.0.1

### Patch Changes

- Updated dependencies [[`1789742`](https://github.com/sanity-io/comlink/commit/1789742e39679e1e7eb7f6dae7662e18409eed09), [`697d216`](https://github.com/sanity-io/comlink/commit/697d216a0ed66633fd61d8a4cba777ef207b1fb6)]:
  - @sanity/comlink@4.0.1

## 2.0.0

### Major Changes

- [`23b3b95`](https://github.com/sanity-io/comlink/commit/23b3b956d33c6a2fcf03174f868f2cee0c280ba5) Thanks [@stipsan](https://github.com/stipsan)! - Drop CJS support, lift node.js req from v18 to v20.19 or newer, or v22.12 or newer

### Patch Changes

- [#17](https://github.com/sanity-io/comlink/pull/17) [`65c7d21`](https://github.com/sanity-io/comlink/commit/65c7d215b1a85dbeb5f36da1bf184b9b9b41c325) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): Update dependency @sanity/visual-editing-types to ^1.1.7

- [#21](https://github.com/sanity-io/comlink/pull/21) [`9fafa1c`](https://github.com/sanity-io/comlink/commit/9fafa1ce54e9f7364309ba89fe7c75baa953ff19) Thanks [@renovate](https://github.com/apps/renovate)! - fix(deps): Update dependency @sanity/visual-editing-types to ^1.1.8

- Updated dependencies [[`23b3b95`](https://github.com/sanity-io/comlink/commit/23b3b956d33c6a2fcf03174f868f2cee0c280ba5)]:
  - @sanity/comlink@4.0.0

## 1.0.33

### Patch Changes

- [`3395096`](https://github.com/sanity-io/comlink/commit/33950967f7e4fd5bd30d8ba39806b095879da9ea) Thanks [@stipsan](https://github.com/stipsan)! - Inline `@sanity/client` typings

## 1.0.32

### Patch Changes

- [`7a2c68d`](https://github.com/sanity-io/comlink/commit/7a2c68daa0f62bbc8b493a5c2a7478112f2d1dc3) Thanks [@stipsan](https://github.com/stipsan)! - Generate .d.ts using rolldown

- Updated dependencies [[`6d2ee43`](https://github.com/sanity-io/comlink/commit/6d2ee43f227b8e93fdb94fe6f886235d9773ee67)]:
  - @sanity/comlink@3.1.1

## [1.0.31](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.29...presentation-comlink-v1.0.31) (2025-10-15)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.1.0
    - @sanity/visual-editing-types bumped to 1.1.7

## [1.0.29](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.28...presentation-comlink-v1.0.29) (2025-09-05)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.1.6

## [1.0.28](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.27...presentation-comlink-v1.0.28) (2025-08-05)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.9

## [1.0.27](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.26...presentation-comlink-v1.0.27) (2025-08-01)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.1.5

## [1.0.26](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.25...presentation-comlink-v1.0.26) (2025-07-24)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.1.4

## [1.0.25](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.24...presentation-comlink-v1.0.25) (2025-07-21)

### Bug Fixes

- **deps:** update dependency @sanity/pkg-utils to v7 ([#3125](https://github.com/sanity-io/visual-editing/issues/3125)) ([58d123b](https://github.com/sanity-io/visual-editing/commit/58d123bace5c58f634f239bea88e1d975ec5c963))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.8
    - @sanity/visual-editing-types bumped to 1.1.3

## [1.0.24](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.23...presentation-comlink-v1.0.24) (2025-07-17)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^7.8.0 ([95f2802](https://github.com/sanity-io/visual-editing/commit/95f2802ab1220a55eebd8816098fe6ae80982370))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.1.2

## [1.0.23](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.22...presentation-comlink-v1.0.23) (2025-07-11)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.7

## [1.0.22](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.21...presentation-comlink-v1.0.22) (2025-07-10)

### Bug Fixes

- **deps:** update dependency @sanity/client to v7.6.0 ([#3020](https://github.com/sanity-io/visual-editing/issues/3020)) ([039b859](https://github.com/sanity-io/visual-editing/commit/039b859f2190453e2d7530f2f9c99ba1209e4808))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.6
    - @sanity/visual-editing-types bumped to 1.1.1

## [1.0.21](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.20...presentation-comlink-v1.0.21) (2025-05-29)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.5
    - @sanity/visual-editing-types bumped to 1.1.0

## [1.0.20](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.19...presentation-comlink-v1.0.20) (2025-05-21)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.4

## [1.0.19](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.18...presentation-comlink-v1.0.19) (2025-05-07)

### Bug Fixes

- **deps:** update dependency @sanity/client to v7.1.0 ([#2984](https://github.com/sanity-io/visual-editing/issues/2984)) ([a9f8b89](https://github.com/sanity-io/visual-editing/commit/a9f8b898e4d6d6556336e69c3916ec06456db1f9))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.3
    - @sanity/visual-editing-types bumped to 1.0.18

## [1.0.18](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.17...presentation-comlink-v1.0.18) (2025-04-30)

### Bug Fixes

- **deps:** require peer dependency @sanity/client to ^7.0.0 ([de3db1f](https://github.com/sanity-io/visual-editing/commit/de3db1f0765b94a792cd44c23ee97f4615efc7cf))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.17

## [1.0.17](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.16...presentation-comlink-v1.0.17) (2025-04-30)

### Bug Fixes

- **deps:** update dependency @sanity/client to v7 ([#2964](https://github.com/sanity-io/visual-editing/issues/2964)) ([473f7ed](https://github.com/sanity-io/visual-editing/commit/473f7edc872a6bc926dcbc7ecbb355fb7fa23229))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.2
    - @sanity/visual-editing-types bumped to 1.0.16

## [1.0.16](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.15...presentation-comlink-v1.0.16) (2025-04-11)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^6.29.0 ([2a8ff1e](https://github.com/sanity-io/visual-editing/commit/2a8ff1e9369b8a27bb3c122d5f5f9046be43c5a1))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.15

## [1.0.15](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.14...presentation-comlink-v1.0.15) (2025-04-10)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.14

## [1.0.14](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.13...presentation-comlink-v1.0.14) (2025-04-01)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^6.28.4 ([#2884](https://github.com/sanity-io/visual-editing/issues/2884)) ([be6dca0](https://github.com/sanity-io/visual-editing/commit/be6dca0867a2f47abccb0cec837968362f7130f5))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.13

## [1.0.13](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.12...presentation-comlink-v1.0.13) (2025-03-24)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.12

## [1.0.12](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.11...presentation-comlink-v1.0.12) (2025-03-17)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.11

## [1.0.11](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.10...presentation-comlink-v1.0.11) (2025-03-14)

### Bug Fixes

- support upcoming presentation debug features ([00db0db](https://github.com/sanity-io/visual-editing/commit/00db0dbc117c435575acc26de3eae52a9f526eef))

## [1.0.10](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.9...presentation-comlink-v1.0.10) (2025-03-12)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^6.28.2 ([#2779](https://github.com/sanity-io/visual-editing/issues/2779)) ([6336984](https://github.com/sanity-io/visual-editing/commit/63369840603698bace92a6b317b830461f65e3ff))
- **deps:** update dependency @sanity/client to ^6.28.3 ([#2808](https://github.com/sanity-io/visual-editing/issues/2808)) ([a2f657d](https://github.com/sanity-io/visual-editing/commit/a2f657dd8a3b63a229492eb5790932da7cacace5))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.10

## [1.0.9](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.8...presentation-comlink-v1.0.9) (2025-03-03)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.9

## [1.0.8](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.7...presentation-comlink-v1.0.8) (2025-02-24)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.8

## [1.0.7](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.6...presentation-comlink-v1.0.7) (2025-02-17)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.7

## [1.0.6](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.5...presentation-comlink-v1.0.6) (2025-02-10)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.6

## [1.0.5](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.4...presentation-comlink-v1.0.5) (2025-02-07)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.5

## [1.0.4](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.3...presentation-comlink-v1.0.4) (2025-01-28)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^6.27.2 ([#2578](https://github.com/sanity-io/visual-editing/issues/2578)) ([de598b8](https://github.com/sanity-io/visual-editing/commit/de598b8b05fae82755faee31162ecb005af65b02))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.4

## [1.0.3](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.2...presentation-comlink-v1.0.3) (2025-01-22)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^6.27.0 (main) ([#2548](https://github.com/sanity-io/visual-editing/issues/2548)) ([faeb98f](https://github.com/sanity-io/visual-editing/commit/faeb98f5b0f029409c1d5c4e2e0bd4c2e0512cbb))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.3

## [1.0.2](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.1...presentation-comlink-v1.0.2) (2025-01-22)

### Bug Fixes

- **deps:** update dependency @sanity/client to ^6.26.0 ([#2539](https://github.com/sanity-io/visual-editing/issues/2539)) ([668143a](https://github.com/sanity-io/visual-editing/commit/668143a55ab81e29140c7b3aa04ca5501b4acdb9))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.2

## [1.0.1](https://github.com/sanity-io/visual-editing/compare/presentation-comlink-v1.0.0...presentation-comlink-v1.0.1) (2025-01-21)

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/visual-editing-types bumped to 1.0.1

## 1.0.0 (2025-01-17)

### Bug Fixes

- replace `@repo/visual-editing-helpers` ([#2520](https://github.com/sanity-io/visual-editing/issues/2520)) ([7784f6f](https://github.com/sanity-io/visual-editing/commit/7784f6f54eb455ec1fe4ec50c387a87a875aceae))

### Dependencies

- The following workspace dependencies were updated
  - dependencies
    - @sanity/comlink bumped to 3.0.1
    - @sanity/visual-editing-types bumped to 1.0.0
