# Changelog

## Next

### Features

- **replay:** expose `maskTextFn` for custom text masking in snapshots and text changes
- **web-sdk:** enable navigation instrumentation by default. Pass `trackNavigation: false` to
  `getWebInstrumentations()` or omit `NavigationInstrumentation` from a custom `instrumentations` array to disable it.
  The deprecated `experimental.trackNavigation` option remains supported as a fallback for compatibility.
- **web-sdk:** report rage clicks, dead clicks and error clicks as frustration events by default
- **web-sdk:** make frustration detection thresholds configurable with `frustrationInstrumentation`
- **web-sdk:** include bounded, privacy-conscious element paths in frustration events
- **user-actions:** add configurable initial activity timeouts globally, through `startUserAction`, and with
  `data-faro-user-action-timeout` element overrides

### Bug Fixes

- **core:** prevent isolated initialization from replacing an existing non-isolated `faro` export
  ([#1846](https://github.com/grafana/faro-web-sdk/issues/1846)).
- **session:** synchronize volatile sessions between same-origin frames after session rotation
- **web-sdk:** use Web Crypto for session sampling when available
- **user-actions:** prevent declarative user actions from attaching duplicate controllers
- **web-sdk:** prevent duplicate sessions when Chrome activates a prerendered page
- **core:** send telemetry that other listeners queue while the page is being hidden, such as spans that tracing
  exports when the page unloads

## [2.18.1](https://github.com/grafana/faro-web-sdk/compare/v2.18.0...v2.18.1) (2026-12-28)


### Bug Fixes

* **security/medium/:** update dependency axios to v1.22.0 [security] ([#2436](https://github.com/grafana/faro-web-sdk/issues/2436)) ([1a32ec8](https://github.com/grafana/faro-web-sdk/commit/1a32ec823d70cf2ce220d8eef2aa4af641b1f86e))
* **web-sdk:** avoid rage clicks on responsive disclosures ([#2424](https://github.com/grafana/faro-web-sdk/issues/2424)) ([e42d7ab](https://github.com/grafana/faro-web-sdk/commit/e42d7ab29279a2ee453e2e121e994265d1f61476))

## [2.18.0](https://github.com/grafana/faro-web-sdk/compare/v2.17.0...v2.18.0) (2026-12-17)

### Features

- **web-tracing:** rule based tracing attribution for micro frontends ([#2386](https://github.com/grafana/faro-web-sdk/issues/2386)) ([8adc3b0](https://github.com/grafana/faro-web-sdk/commit/8adc3b0e11ef5c804b062ee1b5a385cf4b5f9b51))

### Bug Fixes

- **security/critical/e2e/smoke:** update dependency vite to v8.3.7 [security] ([#2428](https://github.com/grafana/faro-web-sdk/issues/2428)) ([a371d0a](https://github.com/grafana/faro-web-sdk/commit/a371d0a3daa6704a9395e830e1a8aebb4ea50a23))
- **security/medium/packages/react:** update dependency semver to v7.8.6 [security] ([#2425](https://github.com/grafana/faro-web-sdk/issues/2425)) ([69729d8](https://github.com/grafana/faro-web-sdk/commit/69729d81ed500a0c0a115a0cdeab9c7819116da1))

## [2.17.0](https://github.com/grafana/faro-web-sdk/compare/v2.16.1...v2.17.0) (2026-12-17)

### Features

- add adaptive sampling prerequisite hooks ([#2388](https://github.com/grafana/faro-web-sdk/issues/2388)) ([68265c9](https://github.com/grafana/faro-web-sdk/commit/68265c957d59fba33914c49b5520442a4c1bc9e9))
- **web-sdk:** include bounded element context in frustration events ([#2390](https://github.com/grafana/faro-web-sdk/issues/2390)) ([40db715](https://github.com/grafana/faro-web-sdk/commit/40db71573ff3dec49401022383479da4767761c8))

### Bug Fixes

- **replay:** add hidden to MaskInputOptions ([#2427](https://github.com/grafana/faro-web-sdk/issues/2427)) ([d67c4a7](https://github.com/grafana/faro-web-sdk/commit/d67c4a722e97059fad8d5097e7b5e80345ade2ab))
- **web-sdk:** count URL changes as click responses ([#2423](https://github.com/grafana/faro-web-sdk/issues/2423)) ([ec22308](https://github.com/grafana/faro-web-sdk/commit/ec223087c209b3f9d870abfe87d98f9450f9cb80))

## [2.16.1](https://github.com/grafana/faro-web-sdk/compare/v2.16.0...v2.16.1) (2026-12-09)

### Bug Fixes

- **security/critical/:** update dependency cross-spawn to v7.1.0 [security] ([#2402](https://github.com/grafana/faro-web-sdk/issues/2402)) ([907a316](https://github.com/grafana/faro-web-sdk/commit/907a3169c574f35d06e5bac75859b15c7f8eddb9))
- **security/high/packages/react:** update dependency react-router-v8 to v8.5.1 [security] ([#2400](https://github.com/grafana/faro-web-sdk/issues/2400)) ([31574bf](https://github.com/grafana/faro-web-sdk/commit/31574bf6a0695409ba3289ff1469a190b57a17a8))
- **security/medium/:** update dependency glob to v14.0.6 [security] ([#2401](https://github.com/grafana/faro-web-sdk/issues/2401)) ([66771a1](https://github.com/grafana/faro-web-sdk/commit/66771a17a148e5d07c739a07f3baf00aafcaed45))
- **web-sdk:** bump ua-parser-js to 1.0.42 ([#2413](https://github.com/grafana/faro-web-sdk/issues/2413)) ([61fc1a7](https://github.com/grafana/faro-web-sdk/commit/61fc1a77ba0f33ac690625dfc67c9859daf89be3))

## [2.16.0](https://github.com/grafana/faro-web-sdk/compare/v2.15.0...v2.16.0) (2026-11-26)

### Features

- **replay:** graduate instrumentation from experimental ([#2372](https://github.com/grafana/faro-web-sdk/issues/2372)) ([1015ed2](https://github.com/grafana/faro-web-sdk/commit/1015ed22bca39f9d52b5eefc29189662b9f60408))

## [2.15.0](https://github.com/grafana/faro-web-sdk/compare/v2.14.0...v2.15.0) (2026-11-20)

### Features

- **release:** add linked prerelease alpha workflow ([#2360](https://github.com/grafana/faro-web-sdk/issues/2360)) ([f83abf1](https://github.com/grafana/faro-web-sdk/commit/f83abf1c799b8a77a51c4b34c25827b9513c8d5f))
- **web-sdk:** make frustration detection thresholds configurable ([#2373](https://github.com/grafana/faro-web-sdk/issues/2373)) ([3bdf858](https://github.com/grafana/faro-web-sdk/commit/3bdf858029f85419e28b0f07d56d02678269cb76))

### Bug Fixes

- **core:** flush items added during the hide event ([#2369](https://github.com/grafana/faro-web-sdk/issues/2369)) ([f4dbb7b](https://github.com/grafana/faro-web-sdk/commit/f4dbb7b18233bceb25c2fac374d4bed64c8a9da0))
- **core:** preserve global faro export after isolated initialization ([#2287](https://github.com/grafana/faro-web-sdk/issues/2287)) ([5941f6d](https://github.com/grafana/faro-web-sdk/commit/5941f6dc643727d8e5aec8a85de08711046bea96))
- **core:** use findIndex when removing instrumentations ([#2378](https://github.com/grafana/faro-web-sdk/issues/2378)) ([bdf6d6d](https://github.com/grafana/faro-web-sdk/commit/bdf6d6ddfb55215487c12f85a9eb4d40d63aaa50))
- **react:** accept history v4 types ([#2379](https://github.com/grafana/faro-web-sdk/issues/2379)) ([c8e33b9](https://github.com/grafana/faro-web-sdk/commit/c8e33b9f0dd211f63b43b55a4677b5378612a9b2))
- **tracing:** refresh exclusions when transports change ([#2285](https://github.com/grafana/faro-web-sdk/issues/2285)) ([e7b5ca6](https://github.com/grafana/faro-web-sdk/commit/e7b5ca6005efd369e0fbd61f001d36d0188b411b))

## [2.14.0](https://github.com/grafana/faro-web-sdk/compare/v2.13.0...v2.14.0) (2026-11-09)

### Features

- **ai-skill:** add Session Replay to faro-web setup skill ([#2323](https://github.com/grafana/faro-web-sdk/issues/2323)) ([0984c67](https://github.com/grafana/faro-web-sdk/commit/0984c675eac846726e804cc21dbbfad7a98c7476))
- **replay:** expose custom text masking ([#2362](https://github.com/grafana/faro-web-sdk/issues/2362)) ([b0faef6](https://github.com/grafana/faro-web-sdk/commit/b0faef625c65688d6f483d1f24d1d2545e755f46))
- **web-sdk:** enable navigation instrumentation by default ([#2334](https://github.com/grafana/faro-web-sdk/issues/2334)) ([b2e6418](https://github.com/grafana/faro-web-sdk/commit/b2e64183d310d2a7bc37d1b9f02075c5dd57b860))

### Bug Fixes

- **deps:** lock file maintenance ([#2329](https://github.com/grafana/faro-web-sdk/issues/2329)) ([4ba8846](https://github.com/grafana/faro-web-sdk/commit/4ba88464adf1660c2420910d832bd7ccf8a0e8ca))
- emit navigation changes after commit ([#2345](https://github.com/grafana/faro-web-sdk/issues/2345)) ([f1b27d3](https://github.com/grafana/faro-web-sdk/commit/f1b27d3d629c0984a9951cea390b267d4d97825e))

## [2.13.0](https://github.com/grafana/faro-web-sdk/compare/v2.12.1...v2.13.0) (2026-10-22)

### Features

- **web-sdk:** report rage, dead and error clicks ([#2314](https://github.com/grafana/faro-web-sdk/issues/2314)) ([9382a99](https://github.com/grafana/faro-web-sdk/commit/9382a99180f6c5396ed385f7338ebec1477c7666))

### Bug Fixes

- allow frontend owners to approve release package metadata ([#2333](https://github.com/grafana/faro-web-sdk/issues/2333)) ([b519200](https://github.com/grafana/faro-web-sdk/commit/b519200e7e283eeb9c6ff62446d3c58d7626e02c))
- **deps:** update npm-dependencies ([#2322](https://github.com/grafana/faro-web-sdk/issues/2322)) ([0ba0597](https://github.com/grafana/faro-web-sdk/commit/0ba0597bf560738e3077a8c3890d5e6608bd6de0))
- **replay:** disable unsupported canvas recording ([#2317](https://github.com/grafana/faro-web-sdk/issues/2317)) ([bd9099c](https://github.com/grafana/faro-web-sdk/commit/bd9099cfac7411604ae28b45196be02ff3126c13))
- **session:** adopt rotated sessions in same-origin iframes ([#2286](https://github.com/grafana/faro-web-sdk/issues/2286)) ([4697c87](https://github.com/grafana/faro-web-sdk/commit/4697c879d398932919332e472b084631f82ac6bc))
- **transport-otlp-http:** serialize all measurement values as OTLP attributes ([#2288](https://github.com/grafana/faro-web-sdk/issues/2288)) ([94a5aeb](https://github.com/grafana/faro-web-sdk/commit/94a5aebac4d306d3cc2105f72c452e4ee3972588))
- **web-sdk:** report zero TLS time for non-secure resources ([#2308](https://github.com/grafana/faro-web-sdk/issues/2308)) ([2540176](https://github.com/grafana/faro-web-sdk/commit/2540176e739b9d8f2abe9b0ee9c2b6cda0bf523a))
- **web-tracing:** enforce a single tracing owner across Faro instances ([#2178](https://github.com/grafana/faro-web-sdk/issues/2178)) ([b71cd77](https://github.com/grafana/faro-web-sdk/commit/b71cd7719e5d0dbcb482a2a2a688f96426405ab1))

## [2.12.1](https://github.com/grafana/faro-web-sdk/compare/v2.12.0...v2.12.1) (2026-09-22)

### Bug Fixes

- **deps:** update npm-dependencies ([#2232](https://github.com/grafana/faro-web-sdk/issues/2232)) ([8cd1f9e](https://github.com/grafana/faro-web-sdk/commit/8cd1f9e6b3192bc08a3fdce0869fbfaef962c5db))
- **security:** pin pacote to 21.5.1 (CVE-2026-9496) ([#2296](https://github.com/grafana/faro-web-sdk/issues/2296)) ([1b6fc3c](https://github.com/grafana/faro-web-sdk/commit/1b6fc3c25d65771da55a430649b82b7e625447fb))
- **session:** preserve sampling state on metadata updates ([#2301](https://github.com/grafana/faro-web-sdk/issues/2301)) ([389cf09](https://github.com/grafana/faro-web-sdk/commit/389cf092465990c24a8b2c460ef567010b586947))
- **web-sdk:** use stronger randomness for session sampling ([#2299](https://github.com/grafana/faro-web-sdk/issues/2299)) ([1b51d37](https://github.com/grafana/faro-web-sdk/commit/1b51d374711a763e5eedd72a1d21e2f97f167c77))
- **web-sdk:** wait for prerender activation before starting sessions ([#2291](https://github.com/grafana/faro-web-sdk/issues/2291)) ([e4bf94d](https://github.com/grafana/faro-web-sdk/commit/e4bf94d00fe9d080734210c5b596fee1eeeb20ad))

## [2.12.0](https://github.com/grafana/faro-web-sdk/compare/v2.11.0...v2.12.0) (2026-09-18)

### Features

- **replay:** expose recording pause controls ([#2265](https://github.com/grafana/faro-web-sdk/issues/2265)) ([5eb9397](https://github.com/grafana/faro-web-sdk/commit/5eb93978e91cdefe2deef25f548283de9a18f64f))
- **replay:** preserve recording identity across tab handoffs ([#2256](https://github.com/grafana/faro-web-sdk/issues/2256)) ([6891fad](https://github.com/grafana/faro-web-sdk/commit/6891fad755ed8b0a74f7d8f32741a0cf8302a4df))
- **replay:** use Grafana privacy classes by default ([#2262](https://github.com/grafana/faro-web-sdk/issues/2262)) ([adb4bea](https://github.com/grafana/faro-web-sdk/commit/adb4bea4f5fd656c0cb6b53189990c826557177c))
- **session:** reconcile ownership before telemetry capture ([#2261](https://github.com/grafana/faro-web-sdk/issues/2261)) ([ea5de81](https://github.com/grafana/faro-web-sdk/commit/ea5de814e01570be8a8ef9225f872e8226e0422e))
- **web-sdk:** make reliable Fetch transport the default ([#2264](https://github.com/grafana/faro-web-sdk/issues/2264)) ([002103d](https://github.com/grafana/faro-web-sdk/commit/002103dfc64c736a588126cd6580825e22aa2e26))

### Bug Fixes

- **core:** do not drop signals added during BatchExecutor flush ([#2257](https://github.com/grafana/faro-web-sdk/issues/2257)) ([227a8d1](https://github.com/grafana/faro-web-sdk/commit/227a8d1c4a241524adac39a6c0f398539c1151f1))
- **deps:** patch Joi prototype pollution vulnerabilities ([#2281](https://github.com/grafana/faro-web-sdk/issues/2281)) ([879b04a](https://github.com/grafana/faro-web-sdk/commit/879b04a0f224b085bade369aeb5a10f2a1c44bcc))
- **deps:** patch js-yaml CVE-2026-84375 ([#2279](https://github.com/grafana/faro-web-sdk/issues/2279)) ([224edc1](https://github.com/grafana/faro-web-sdk/commit/224edc14086cf27367f9dcdddd2b4aeb8a652f0a))
- **deps:** patch smol-toml denial of service ([#2280](https://github.com/grafana/faro-web-sdk/issues/2280)) ([0a216b0](https://github.com/grafana/faro-web-sdk/commit/0a216b0d48e41c62dcb3c24a733812cc4cbf9330))
- **fetch-v2:** bind session invalidation to request identity ([#2259](https://github.com/grafana/faro-web-sdk/issues/2259)) ([104e1a7](https://github.com/grafana/faro-web-sdk/commit/104e1a7ae57e3e9bd379ff85191a94a9a123e5a5))
- **replay:** discard invalidated recorder attempts ([#2260](https://github.com/grafana/faro-web-sdk/issues/2260)) ([f3e8f24](https://github.com/grafana/faro-web-sdk/commit/f3e8f2496cc3b1f0c5bdc29c3fb220f3b039ddf5))
- **replay:** stop logging page errors as session replay errors ([#2284](https://github.com/grafana/faro-web-sdk/issues/2284)) ([0b8fafd](https://github.com/grafana/faro-web-sdk/commit/0b8fafd0ca5bb1e1e96d3123f44cbd08b3161069))
- **user-actions:** trigger user actions from clicks on nested child elements ([#2239](https://github.com/grafana/faro-web-sdk/issues/2239)) ([dbe7340](https://github.com/grafana/faro-web-sdk/commit/dbe73403cf0c371376bb367e879d9b9823ce60fe))

## [2.11.0](https://github.com/grafana/faro-web-sdk/compare/v2.10.0...v2.11.0) (2026-08-26)

### Features

- **web-tracing:** omit trace context for unsampled sessions ([#2251](https://github.com/grafana/faro-web-sdk/issues/2251)) ([f839439](https://github.com/grafana/faro-web-sdk/commit/f8394392cf76e4bf04dd42a994f817d78fef32e3))

### Bug Fixes

- **web-sdk:** retry transient Faro delivery failures ([#2247](https://github.com/grafana/faro-web-sdk/issues/2247)) ([8f15301](https://github.com/grafana/faro-web-sdk/commit/8f15301e943e87889258748c57f77cc12617aaba))

## [2.10.0](https://github.com/grafana/faro-web-sdk/compare/v2.9.0...v2.10.0) (2026-08-17)

### Features

- **web-sdk:** forward LCP resource details and LoAF-based INP attribution in web vitals measurements ([#2187](https://github.com/grafana/faro-web-sdk/issues/2187)) ([557e94d](https://github.com/grafana/faro-web-sdk/commit/557e94d9d171c19ba0879f4834014e3b7eb09b1c))

### Bug Fixes

- **core:** keep config.paused in sync with pause and unpause ([#2196](https://github.com/grafana/faro-web-sdk/issues/2196)) ([dd2f505](https://github.com/grafana/faro-web-sdk/commit/dd2f5051cd3b14ab7c2bc54a637f3931c265b4f2))
- **core:** make removeBeforeSendHooks remove the hooks ([#2208](https://github.com/grafana/faro-web-sdk/issues/2208)) ([4378883](https://github.com/grafana/faro-web-sdk/commit/43788833147ae0bb679d84f92eda2b54714a720b))
- **deps:** bump vulnerable transitive deps ([#2193](https://github.com/grafana/faro-web-sdk/issues/2193)) ([41065ec](https://github.com/grafana/faro-web-sdk/commit/41065ecb63e607b1dd28cd6844c0e9c3b281632e))
- **deps:** update dependency web-vitals to v6 ([#2164](https://github.com/grafana/faro-web-sdk/issues/2164)) ([42f154f](https://github.com/grafana/faro-web-sdk/commit/42f154f33ac99c97c4d02d33a03cc4468eb1414e))
- **deps:** update npm-dependencies ([#2154](https://github.com/grafana/faro-web-sdk/issues/2154)) ([9bc88e6](https://github.com/grafana/faro-web-sdk/commit/9bc88e63dfd1be55cc93f493639fd8e5fe8ae69b))
- **replay:** strip query string and fragment from rrweb Meta event href ([#2127](https://github.com/grafana/faro-web-sdk/issues/2127)) ([fd0fa45](https://github.com/grafana/faro-web-sdk/commit/fd0fa452aaf5102e99a1319cb2fb1c6b31f8cb8b))
- **replay:** use fixed-length mask for input values ([#2126](https://github.com/grafana/faro-web-sdk/issues/2126)) ([80dac72](https://github.com/grafana/faro-web-sdk/commit/80dac72b90b7639b047ba4afb5f57f0ad255867d))
- **security/high/packages/react:** update dependency react-router to v7.18.2 [security] ([#2214](https://github.com/grafana/faro-web-sdk/issues/2214)) ([635bee6](https://github.com/grafana/faro-web-sdk/commit/635bee6b8b8cf7b4517f8569bceff8b665fdeaf1))
- **security/high/:** update dependency brace-expansion to v5.0.9 [security] ([#2204](https://github.com/grafana/faro-web-sdk/issues/2204)) ([ffc90b0](https://github.com/grafana/faro-web-sdk/commit/ffc90b0271d7e9732ffb23c9a6dec2bf2df70307))
- **security/medium/:** update dependency postcss to v8.5.23 [security] ([#2205](https://github.com/grafana/faro-web-sdk/issues/2205)) ([23894be](https://github.com/grafana/faro-web-sdk/commit/23894be300b7edf1c2752327621b6ce3d50355e4))
- **web-sdk:** measure the keepalive budget in bytes ([#2199](https://github.com/grafana/faro-web-sdk/issues/2199)) ([c68f22d](https://github.com/grafana/faro-web-sdk/commit/c68f22dcfb1ce502644e1468de31377d257f61db))
- **web-sdk:** stop stack parsing from stalling on large error payloads ([#2197](https://github.com/grafana/faro-web-sdk/issues/2197)) ([12f3a39](https://github.com/grafana/faro-web-sdk/commit/12f3a399dd6fb6a8b7edebecabb1166c0c21b181))
- **web-tracing:** stop injecting traceparent while Faro is paused ([#2198](https://github.com/grafana/faro-web-sdk/issues/2198)) ([bb09041](https://github.com/grafana/faro-web-sdk/commit/bb09041ff3599539126d93d1de83e6519aa4c5d2))
- **web-tracing:** type the full set of fetch and xhr instrumentation options ([#2200](https://github.com/grafana/faro-web-sdk/issues/2200)) ([4b90404](https://github.com/grafana/faro-web-sdk/commit/4b904045c93fb08a4f0b26f95f3b7f39c5373c1c))

## [2.9.0](https://github.com/grafana/faro-web-sdk/compare/v2.8.2...v2.9.0) (2026-07-29)

### Features

- **user-actions:** add configurable initial activity timeout ([#2183](https://github.com/grafana/faro-web-sdk/issues/2183)) ([dd10a3d](https://github.com/grafana/faro-web-sdk/commit/dd10a3da7a6f775cd2fe630d0de36ca42f8bee05))

### Bug Fixes

- **security/critical/:** update dependency tar to v7.5.21 [security] ([#2180](https://github.com/grafana/faro-web-sdk/issues/2180)) ([d4aac6d](https://github.com/grafana/faro-web-sdk/commit/d4aac6d757dbf86c91c4ed0de01fbeb9f8b86f2a))
- **security/high/:** update dependency js-yaml to v4.3.0 [security] ([#2181](https://github.com/grafana/faro-web-sdk/issues/2181)) ([741dc5d](https://github.com/grafana/faro-web-sdk/commit/741dc5d1eddfa058265f71b3aa4e9d2750bb6347))
- **web-sdk:** derive performance timestamps from wall clock to survive system suspend ([#2182](https://github.com/grafana/faro-web-sdk/issues/2182)) ([623efe2](https://github.com/grafana/faro-web-sdk/commit/623efe261a48adffff57a1e68616096366a2ad14))

## [2.8.2](https://github.com/grafana/faro-web-sdk/compare/v2.8.1...v2.8.2) (2026-07-01)

### Bug Fixes

- **session:** attribute the rotation-triggering signal to the new session
  ([#2168](https://github.com/grafana/faro-web-sdk/issues/2168))
  ([923d3b8](https://github.com/grafana/faro-web-sdk/commit/923d3b80cea70ebac284e805df7fdfd68975783b))
- **session:** stop a background tab from emitting an expired session id
  ([#2167](https://github.com/grafana/faro-web-sdk/issues/2167))
  ([eba5c2f](https://github.com/grafana/faro-web-sdk/commit/eba5c2fbc7d5341912b537ad518092489d82c68b))

## [2.8.1](https://github.com/grafana/faro-web-sdk/compare/v2.8.0...v2.8.1) (2026-06-26)

### Bug Fixes

- **web-sdk:** harden fetch keepalive handling ([#2151](https://github.com/grafana/faro-web-sdk/issues/2151)) ([29c6327](https://github.com/grafana/faro-web-sdk/commit/29c632710f48e2d9081468d09f8f04581797dd34))

## [2.8.0](https://github.com/grafana/faro-web-sdk/compare/v2.7.1...v2.8.0) (2026-06-25)

### Features

- **web-sdk:** add gzip request compression to FetchTransport
  ([#2028](https://github.com/grafana/faro-web-sdk/issues/2028))
  ([acf7e29](https://github.com/grafana/faro-web-sdk/commit/acf7e29121cf6f04d0719ad7eebd610909457c1a))

### Bug Fixes

- **ci:** align Renovate npm cooldown with yarn 7-day age gate
  ([#2133](https://github.com/grafana/faro-web-sdk/issues/2133))
  ([62be84c](https://github.com/grafana/faro-web-sdk/commit/62be84cb0acad9ac7e2b46741d4a3df4176c5b80))
- **ci:** sign release-please lockfile-refresh commit via GitHub API
  ([#2150](https://github.com/grafana/faro-web-sdk/issues/2150))
  ([d662d78](https://github.com/grafana/faro-web-sdk/commit/d662d78fdc815ddd246fffe2000579408ad123b2))
- **core:** allow BatchExecutor to run in worker scopes ([#2122](https://github.com/grafana/faro-web-sdk/issues/2122)) ([07d5282](https://github.com/grafana/faro-web-sdk/commit/07d5282962df56f1a194be120891720591704e1d))
- **deps:** update npm-dependencies past 7-day cooldown ([#2138](https://github.com/grafana/faro-web-sdk/issues/2138)) ([f8ef28e](https://github.com/grafana/faro-web-sdk/commit/f8ef28e8e130b0c1a663ea5f49a0345ae4453999))
- **security/high/e2e/smoke:** update security e2e/smoke vite to v8.0.16 [security]
  ([#2129](https://github.com/grafana/faro-web-sdk/issues/2129))
  ([f52baee](https://github.com/grafana/faro-web-sdk/commit/f52baeeb407126b4cc3f732e863c7da04ec86c8d))
- **security/medium/:** update security tar to v7.5.16 [security]
  ([#2130](https://github.com/grafana/faro-web-sdk/issues/2130))
  ([cec1026](https://github.com/grafana/faro-web-sdk/commit/cec1026a1e64151f13a7814c214a2cb51f455e19))
- **web-sdk:** report service worker time as 0 when no service worker is used
  ([#2149](https://github.com/grafana/faro-web-sdk/issues/2149))
  ([13ab0a4](https://github.com/grafana/faro-web-sdk/commit/13ab0a4cf95f4d325c3c352bd7bddb3c3fc4324d))
- **web-tracing:** update @opentelemetry/core to v2.8.0 [security]
  ([#2136](https://github.com/grafana/faro-web-sdk/issues/2136))
  ([a73fb1f](https://github.com/grafana/faro-web-sdk/commit/a73fb1f50ac906110f6e059438c46a4c823e8b8c))

## [2.7.1](https://github.com/grafana/faro-web-sdk/compare/v2.7.0...v2.7.1) (2026-06-03)

### Bug Fixes

- **core:** use crypto.getRandomValues in genShortID ([#2108](https://github.com/grafana/faro-web-sdk/issues/2108)) ([7f54972](https://github.com/grafana/faro-web-sdk/commit/7f549728a023b0ac22bcd5e141fad22dea0347d9))
- **deps:** regenerate yarn.lock to drop stale semver descriptor
  ([#2107](https://github.com/grafana/faro-web-sdk/issues/2107))
  ([9ada1a0](https://github.com/grafana/faro-web-sdk/commit/9ada1a06630b8b4aae0769f96d868453e1c57b5e))
- **instrumentation:** incomplete regular expression for hostnames
  ([#2096](https://github.com/grafana/faro-web-sdk/issues/2096))
  ([fc43fb5](https://github.com/grafana/faro-web-sdk/commit/fc43fb581820949d4a3eb8ce46e426d6c6582932))
- **react:** import unknownString from declared @grafana/faro-web-sdk
  ([#2116](https://github.com/grafana/faro-web-sdk/issues/2116))
  ([28e1efd](https://github.com/grafana/faro-web-sdk/commit/28e1efd1e3a07ec0f75e3ad28eec6f742191a000))
- **web-sdk:** cap stack-frame line length to bound regex backtracking
  ([#2109](https://github.com/grafana/faro-web-sdk/issues/2109))
  ([b484c31](https://github.com/grafana/faro-web-sdk/commit/b484c31ac1b6614eaea43802ef332322f9ab3716))

## [2.7.0](https://github.com/grafana/faro-web-sdk/compare/v2.6.3...v2.7.0) (2026-05-20)

### Features

- **core:** include git commit hash in app meta ([#2039](https://github.com/grafana/faro-web-sdk/issues/2039)) ([9c82ce4](https://github.com/grafana/faro-web-sdk/commit/9c82ce49bc6d02c8a9b9a83227f101ce224a79b8))

### Bug Fixes

- **core:** fall back to window when resolving Metro bundle id
  ([#2079](https://github.com/grafana/faro-web-sdk/issues/2079))
  ([3cfd620](https://github.com/grafana/faro-web-sdk/commit/3cfd6204b7bc83e5c440c523b6287993ccfbd728))
- **demo:** bind Tempo OTLP receiver to 0.0.0.0 so Alloy can reach it
  ([#2038](https://github.com/grafana/faro-web-sdk/issues/2038))
  ([7a0af53](https://github.com/grafana/faro-web-sdk/commit/7a0af536a4a7254bf62473b20d04cf937ecd246a))
- **demo:** use `grafana server` subcommand for Grafana 13 image
  ([#2035](https://github.com/grafana/faro-web-sdk/issues/2035))
  ([5d92107](https://github.com/grafana/faro-web-sdk/commit/5d9210769e5e0752f41a3f543089397d9fe8149a))
- **deps:** update npm-dependencies ([#2077](https://github.com/grafana/faro-web-sdk/issues/2077)) ([8574f55](https://github.com/grafana/faro-web-sdk/commit/8574f5579b8c84a829269aa7e19e76238daa6b6e))
- pin package manager and disable yarn/npm scripts ([#2075](https://github.com/grafana/faro-web-sdk/issues/2075)) ([ef2d248](https://github.com/grafana/faro-web-sdk/commit/ef2d248259f99e3e712bceff0f6fc99f6b0d81e1))

## [2.6.3](https://github.com/grafana/faro-web-sdk/compare/v2.6.2...v2.6.3) (2026-05-11)

### Bug Fixes

- **ci:** make release-please auto-tag on merge ([#2069](https://github.com/grafana/faro-web-sdk/issues/2069)) ([de9e2f0](https://github.com/grafana/faro-web-sdk/commit/de9e2f05c28ea5644a8f8647c41f8eb686e2736c))

## [2.6.2](https://github.com/grafana/faro-web-sdk/compare/v2.6.1...v2.6.2) (2026-05-11)

### Bug Fixes

- **ci:** include ${component} in release-please PR title
  ([#2066](https://github.com/grafana/faro-web-sdk/issues/2066))
  ([367aacc](https://github.com/grafana/faro-web-sdk/commit/367aacc76fbb4777a61da40652bbe891826e0039))

## [2.6.1](https://github.com/grafana/faro-web-sdk/compare/v2.6.0...v2.6.1) (2026-05-11)

### Bug Fixes

- **ci:** set release-please PR title pattern with version
  ([#2063](https://github.com/grafana/faro-web-sdk/issues/2063))
  ([4310b16](https://github.com/grafana/faro-web-sdk/commit/4310b1685b4963de539919a15edd797aa21d032b))

## [2.6.0](https://github.com/grafana/faro-web-sdk/compare/v2.5.0...v2.6.0) (2026-05-11)

### Features

- **replay:** pause recording after user inactivity ([#2015](https://github.com/grafana/faro-web-sdk/issues/2015)) ([fedbe7f](https://github.com/grafana/faro-web-sdk/commit/fedbe7ff41c592a7782737ea2200680cf8796800))
- **web-sdk:** add `httpHost` to `faro.performance.resource` events
  ([#2014](https://github.com/grafana/faro-web-sdk/issues/2014))
  ([517d26f](https://github.com/grafana/faro-web-sdk/commit/517d26f17f96d21990e52c5804a0b77676f685df))

### Bug Fixes

- **ci:** anchor release-please at v2.5.0 commit on main
  ([#2061](https://github.com/grafana/faro-web-sdk/issues/2061))
  ([9a99abf](https://github.com/grafana/faro-web-sdk/commit/9a99abf6c119c17652335880d0116321d0036a1e))
- **ci:** consolidate release-please into single changelog and unblock release PR
  ([#2048](https://github.com/grafana/faro-web-sdk/issues/2048))
  ([1454048](https://github.com/grafana/faro-web-sdk/commit/14540489ca20ff2e1797700f14e440a7ea637709))
- **ci:** correct jsonpath syntax in release-please extra-files
  ([#2049](https://github.com/grafana/faro-web-sdk/issues/2049))
  ([0ca2dfe](https://github.com/grafana/faro-web-sdk/commit/0ca2dfe5d833c871ed115b9ed07854ea4e4fdbfb))
- **ci:** correct release-please changelog-path to unblock release flow
  ([#2045](https://github.com/grafana/faro-web-sdk/issues/2045))
  ([1682dd9](https://github.com/grafana/faro-web-sdk/commit/1682dd9b959f7ac336d61fd65b91838e9166e87c))
- **ci:** exclude CHANGELOG.md from markdownlint ([#2062](https://github.com/grafana/faro-web-sdk/issues/2062)) ([844256b](https://github.com/grafana/faro-web-sdk/commit/844256be8dfaf615c254f65bacb958c4a7eebfb4))
- **ci:** pre-format release-please PR to satisfy prettier check
  ([#2051](https://github.com/grafana/faro-web-sdk/issues/2051))
  ([848ad90](https://github.com/grafana/faro-web-sdk/commit/848ad907e7b1dc8b866b10335b3ecce3354e99a2))
- **ci:** two-stage yarn install in release-please cleanup step
  ([#2053](https://github.com/grafana/faro-web-sdk/issues/2053))
  ([b87bd7c](https://github.com/grafana/faro-web-sdk/commit/b87bd7c5e50eb76555a2477b0bdecda43c6ff473))
- **deps:** update npm-dependencies ([#2058](https://github.com/grafana/faro-web-sdk/issues/2058)) ([7f4f4d5](https://github.com/grafana/faro-web-sdk/commit/7f4f4d5f679671f04cdab654c194bdbb9ed42332))

## 2.5.0

- Fix (`@grafana/faro-web-sdk`): Use monotonic clock instead of wall clock for duration
  measurements (#2016).

- Fix (`@grafana/faro-core`): `faro.api` is now a no-op before `initializeFaro()` runs,
  preventing `TypeError: faro.api is undefined` when accessed pre-initialization or with
  duplicate singleton copies (#1889).

- Feature (`@grafana/faro-core`): Extend TS types for new Faro spec fields — `MetaOS`,
  `MetaDevice`, `meta.os`, `meta.device`, `meta.app.installationId`, and `fatal` on
  `ExceptionEventDefault`. `meta.device` and `meta.app.installationId` are not populated
  by the Web SDK. `fatal` can be set via `pushError(err, { fatal: true })` and participates
  in dedupe (#1997).

- Feature (`@grafana/faro-web-sdk`): New default `osMeta` provider populates `meta.os`
  (`name`, `version`) from the user agent. Registered automatically and re-exported for
  custom meta setups (#1997).

- Fix (`@grafana/faro-core`): Exception dedupe now considers the stacktrace. The dedupe
  key previously referenced a non-existent `stackTrace` field (camelCase typo), so errors
  with the same message/type but different stacks were deduped. Consumers relying on
  `config.dedupe` may see an increase in reported exceptions (#1997).

- Chore (`@grafana/faro-*`): Pinned `protobufjs` to `^8.0.1` to remediate CVE-2026-41242,
  and updated multiple other dependencies (#2008, #2010, #2011, #2012, #2017, #2019).

## 2.4.0

- Chore (`@grafana/faro-*`): Updated `protobufjs` to `^8.0.1` to remediate CVE-2026-41242.

- Feature (`@grafana/faro-transport-otlp-http`): Allow async dynamic header values for the OTLP
  HTTP transport. Each header value can be a function returning `Promise<string>`, resolved at
  request time (e.g. for token refresh). Sync dynamic headers (`() => string`) continue to work
  (#1490).

- Feature (`@grafana/faro-instrumentation-replay`): Emit a `faro.session_recording.started` Faro
  event when rrweb session recording successfully starts, so backends can identify which sessions
  have an associated recording (#1925).

- Fix (`@grafana/faro-web-sdk`): `getErrorDetails` now preserves the `type` field for `Error`
  subclasses (e.g. `TypeError`, `RangeError`, `SyntaxError`) when captured via `console.error`
  or the global error handler (#1971).

- Chore (`@grafana/faro-*`): Updated multiple dependencies to address security vulnerabilities
  (#1973, #1969, #1976, #1980, #1968, #1965).

## 2.3.1

- Fix (`@grafana/faro-web-sdk`): Prevent infinite recursion in session meta sync when session
  attributes contain values not surviving JSON serialization such as `undefined` (#1956).

- Chore (`@grafana/faro-*`): Updated multiple dependencies to address security vulnerabilities
  (#1948, #1941).

## 2.3.0

- Feature (`@grafana/faro-web-sdk`): Fetch transport now supports async dynamic header values.
  Each header value can be a function returning `Promise<string>`, resolved at request time
  (e.g. for token refresh). Sync dynamic headers (`() => string`) continue to work (#1490).

- Feature (`@grafana/faro-core`): Add optional `fingerprint` attribute to exception events for
  custom error grouping. The fingerprint can be passed via `pushError` options or set in the
  `beforeSend` hook.

- Feature (`@grafana/faro-instrumentation-replay`): Enable full input and text
  masking by default (`maskAllInputs: true`, `maskTextSelector: '*'`) (#1926).

- Feature (`@grafana/faro-instrumentation-replay`): Add `samplingRate` option to
  `ReplayInstrumentationOptions` to decouple replay coverage from global session sampling (#1919).

- Chore (`@grafana/faro-*`): Updated multiple dependencies to address security vulnerabilities
  (#1931, #1922, #1930).

## 2.2.4

- Feature (`@grafana/faro-instrumentation-replay` [experimental]): Add `recordAfter` option
  to configure replay recording start timing (`DOMContentLoaded` or `load`), with `load`
  as the default.

- Chore (`@grafana/faro-*`): Updated multiple dependencies including OpenTelemetry v0.212.0 and
  npm-run-all2 v7 (#1900, #1899, #1891, #1902).

- Chore (demo): Updated dependency react-router to v7.12.0 to address security vulnerability (#1834).

## 2.2.3

- Feature (`@grafana/faro-react`): Add `createReactRouterV7Options` and
  `createReactRouterV7DataOptions` helper functions for easier React Router v7
  configuration (#1879).

- Fix (`@grafana/faro-react`): Migrated from new JSX transform (`react-jsx`) to classic JSX transform
  (`react`) to prevent bundling `react/jsx-runtime` with the package. This fixes compatibility issues
  with React 19 and older React versions where bundled JSX runtime could cause breakage. React and
  react-dom are now properly treated as external peer dependencies in all bundle formats (#1878).

- Fix (`@grafana/faro-web-tracing`): Fixed a race condition where `faro.tracing.*` events were
  always sent via the global Faro instance instead of the SDK instance associated with the
  FaroTraceExporter. This caused events to be incorrectly attributed in multi-instance setups
  (#1874).

- Chore (`@grafana/faro-core`, `@grafana/faro-web-sdk`): SDK name
  (`meta.sdk.name`) is now included in payload metadata alongside
  version. The SDK name is set to `faro-web`
  in web-sdk configuration. If web sdk meta was included manually previously,
  it could potentially be breaking as instrumentation metas are removed
  and sdk name changed from `@grafana/faro-core`to`faro-web` (#1865).

## 2.2.2

- Chore (`@grafana/faro-web-sdk`): Pin ua-parser-js package version (#1867).

## 2.2.1

- Fix (`@grafana/faro-core`): Buffered items are now correctly sent when a user action is cancelled
  (#1861).

- Chore (`@grafana/faro-*`): Updated multiple dependencies to address security vulnerabilities
  (#1855).

- Chore (`@grafana/faro-*`): Updated multiple otel dependencies (#1856).

## 2.2.0

- Feature (`@grafana/faro-web-sdk`): Fetch transport now supports dynamic header values.
  Each header can be a static string or a function returning a string, resolved at request
  time (#1490).

- Feature (`@grafana/faro-transport-otlp-http [experimental]`): OLTP HTTP transport now supports
  dynamic header values. Each header can be a static string or a function returning a string,
  resolved at request time (#1490).

- Fix (`@grafana/faro-web-sdk`): Console instrumentation now correctly handles multiple SDK
  instances (#1825).

- Chore (`@grafana/faro-*`): Updated multiple dependencies to address security vulnerabilities.

## 2.1.0

- Feature (`@grafana/faro-react`): support for React 19 and React Router 7

- Fix (`@grafana/faro-web-sdk`): CSP violation events now correctly capture all SecurityPolicyViolationEvent
  attributes. Previously, properties like `blockedURI`, `documentURI`, and others were missing because
  native browser event properties are getters on the prototype chain, not own enumerable properties (#1491)

- Fix (`@grafana/faro-web-sdk`): circular dependency between events and userActions APIs (#1793)

## 2.0.2

- Breaking (`@grafana/faro-web-sdk`): User action events now have a standardized event name
  (`faro.user.action`), with the specific user action name moved to a parameter for improved
  consistency and filtering capabilities.
  **Migration note:** If you previously filtered user action events by event name, update your
  queries to use the new event name (`faro.user.action`) and filter by the `userActionName`
  attribute for the specific action.

- Breaking (`@grafana/faro-web-sdk`): Web vitals now always tracks attribution data. The
  `trackWebVitalsAttribution` and `webVitalsInstrumentation.trackAttribution` configuration flags have
  been removed. Attribution data is now collected by default and cannot be disabled.
  **Migration note:** If you were using `trackWebVitalsAttribution: false` or
  `webVitalsInstrumentation: { trackAttribution: false }` to disable attribution, remove these options
  from your configuration. Attribution data will now always be included in web vitals measurements.

- Breaking (`@grafana/faro-web-sdk`): Removed the `trackUserActionsPreview` option from Faro
  configuration. User actions instrumentation is now always enabled by default (#1772).
  **Migration note:** If you previously used `trackUserActionsPreview: true` or left it unset,
  simply remove this option - no further action is required. If you had set
  `trackUserActionsPreview: false` to disable user actions tracking, you now need to exclude the
  `UserActionInstrumentation` from your instrumentations array manually.

- Feature (`@grafana/faro-web-sdk`) [experimental]: Added navigation instrumentation to track soft
  navigations (same-document navigations). The instrumentation monitors URL changes, DOM mutations,
  HTTP requests, and user interactions to automatically detect and report navigation events with
  details including fromUrl, toUrl, and duration. Enable by setting `experimental.trackNavigation: true`
  in the configuration.

- Fix (`@grafana/faro-web-sdk`): Fixed an issue where custom severity and custom trigger properties
  were not being included in user action attributes (#1551)
- Fix (`@grafana/faro-web-sdk`): Fixed an error when `initializeFaro` is called without any window
  object present (#1643)

## 2.0.0.beta-2

- Fix (`@grafana/faro-web-tracing`): fixed error with the web-tracing CDN bundle related to
  incorrect dependency import of the getActiveUserAction API (#1500)

## 2.0.0.beta

- Feature (`@grafana/faro-web-sdk`): Updated the web-vitals library to v5 (#1386)
- Feature (`@grafana/faro-web-sdk`): Added user actions to the API (#1384)
- Feature (`@grafana/faro-web-sdk`): Added user actions severity (#1418)

- Chore (`@grafana/faro-*`): set default node version to lts/jod
- Fix (`@grafana/faro-web-sdk`): Update `webkitLineRegex` to prevent the
  function name capture group from matching URLs

### Breaking

Breaking changes coming with Faro version 2

- **`@grafana/faro-web-tracing`**
  - Removed the deprecated `FaroSessionSpanProcessor` which is replaced by the
    `FaroMetaAttributesSpanProcessor`. While `FaroSessionSpanProcessor` wasn't used anymore,
    it was kept for users using it in manual Faro + OTel setups.
  - Removed the deprecated `session_id` attribute in favor of `session.id`.

- **`@grafana/faro-web-sdk`**
  - Removed deprecated console instrumentation config options. Configure the instrumentation through
    global Faro options as documented in [How to use the console instrumentation](https://grafana.com/docs/grafana-cloud/monitor-applications/frontend-observability/instrument/console-instrumentation/#how-to-use-the-console-instrumentation).
  - Removed the internal deprecated Faro conventions names object. If you were using this export,
    the names are now available through individual constant exports.
  - **Experimental packages**:
    Removed the `instrumentation-fetch`, `instrumentation-xhr`, and `instrumentation-performance-timeline`
    packages due to lack of maintenance. These packages remain available on NPM but are flagged as deprecated.

## 1.19.0

- Feature (`@grafana/faro-web-sdk`): Add CSP instrumentation (#1312)

- Improvement (`@grafana/faro-*`): Rename `userActionEventType` to `userActionTrigger` for improved clarity (#1298)

- Chore (`@grafana/faro-web-sdk`): Prevent tracking of custom collector URLs that don't match the Faro collector
  URL structure (#1297)
- Chore (`@grafana/faro-core`): Ensure first instrumentation gets properly removed (#1312)
- Chore (`@grafana/faro-*`): Remove Node.js 23 from build and test matrix as it's EoL (#1343)
- Chore (`@grafana/faro-*`): upgrade to yarn 4

## 1.18.2

- Improvement (`@grafana/faro-web-sdk`): don't attach user action context to http request when in halt mode (#1249)

- Chore (`@grafana/faro-*`): Updated Node.js version support by removing Node.js 18 (EOL) and adding Node.js 24
  LTS (#1259).

## 1.18.1

- Chore (`@grafana/faro-*`): Revert "Changed Node.js version support by removing Node.js 18 because it is EOL" (#1195).

## 1.18.0

- Improvement (`@grafana/faro-web-sdk`): Track transfer size for resource requests
  (#1169).

- Fix (`@grafana/faro-web-sdk`): Fixed the ignored errors matching logic to properly identify
  errors based on stack trace content (#1168).

- Chore(deps): Changed Node.js version support by removing Node.js 18 because it is EOL (#1180).

## 1.17.2

- Fix (`@grafana/faro-web-sdk`): Fixed incorrect calculation of TLS negotiation time in
  performance metrics (#1156).

- Improvement (`@grafana/faro-web-sdk`): Prevent negative values in performance timing measurements
  (#1154).

## 1.17.1

- Fix (`@grafana/faro-web-tracing`): Fixed an issue with HTTP request sidecar events not being
  transmitted when using the CDN distribution (#1139).

- Fix (`@grafana/faro-react`): Export the `ExceptionEventExtended` type from the package, allowing
  users to import all necessary types from a single source (#1141).

## 1.17.0

- Feature (`@grafana/faro-web-sdk`): Add option to preserve original JavaScript error objects,
  making them accessible within the `beforeSend` function for advanced error handling (#1133).
- Improvement (`@grafana/faro-web-sdk`): Enhanced web vitals monitoring by automatically tracking
  attribution data by default (#991).

## 1.16.0

- Improvement (`@grafana/faro-web-sdk`): Provide a function to start a user-action (#1115).
- Dependencies (`@grafana/faro-*`): Upgrade OpenTelemetry dependencies to v0.200.\* (#1126).

## 1.15.0

- Feature (`@grafana/faro-web-sdk`): Alpha version of user actions instrumentation (#1101).

- Fix (`@grafana/faro-web-tracing`): Fixed unexpected behavior in xhr instrumentation when custom
  objects with a `toString` method were used as URLs (#1100).

- Dependencies (`@grafana/faro-*`): Upgrade to TypeScript 5.8.2 (#1092)

## 1.14.3

- Improvement (`@grafana/faro-core`): Avoid sending empty `attributes` or `context` objects
  when no data is provided (#1089)

## 1.14.1

- Improvement (`@grafana/faro-web-sdk`): The ignored errors parser now also parses stack traces.
  This is helpful, for example, to exclude all errors thrown by extensions (#1000).

## 1.14.0

- Feature (`@grafana/faro-web-sdk`): Provide a `webVitalsInstrumentation.reportAllChanges` option to report
  all changes for web vitals (#981)
- Feature (`@grafana/faro-web-sdk`): Enhance user meta properties to align with OTEL semantic
  conventions for user attributes (#990)
- Feature (`@grafana/faro-web-tracing`): Add user attributes to spans (#990)

### Breaking

- Improvement (`@grafana/faro-web-tracing`): Removed `@opentelemetry/context-zone` as it is not
  required for the default instrumentations.

  Users who need `ZoneContextManager` for additional OTEL instrumentations can inject it via the
  web-tracing configuration.

  ```ts
  initializeFaro({
    // ...
    instrumentations: [
      // ...
      new TracingInstrumentation({
        contextManager: new ZoneContextManager(),
        instrumentations: [/* custom instruments */],
      }),
    ],
    // ...
  });
  ```

## 1.13.3

- Chore (`@grafana/faro-web-sdk`): Ensure all properties in `attributes` and `context` objects are
  stringified when sending custom signals (#952)

## 1.13.2

- Fix (`@grafana/faro-web-sdk`): The optional context object in the `pushError` API now correctly
  stringifies all provided values (#944)

## 1.13.1

- Fix (`@grafana/faro-web-sdk`): Corrected the `setPage()` API to update the `page.id` properly and
  correctly merge with the active page metadata (#933)

## 1.13.0

- Feature (`@grafana/faro-web-sdk`): Provide APIs to send `service.name` override instructions to the
  receiver (#893)
- Feature (`@grafana/faro-web-sdk`): Introduced `setPage(meta)` API to overwrite page metadata and
  added an option to inject a custom `pageId` parser for generating custom `pageId`s continuously
  (#923)
- Feature (`@grafana/faro-web-sdk`): Enables support to provide a custom serializer for console
  error properties (#901)

- Improvement (`@grafana/faro-web-sdk`): Send an event for `service.name` overrides (#903)
- Improvement (`@grafana/faro-*`) Add required Node engines to package.json (#913)

- Fix (`faro demo`): Add missing json files to Docker image (#925).

## 1.12.3

- Feat (`@grafana/faro-web-tracing`): add duration to events from traces (#861)
- Fix (`@grafana/faro-transport-otlp-http [experimental]`): Prevent sending requests when the
  endpoint URL is not configured (#827).
- Dependencies (`@grafana/faro-web-tracing`): upgrade otel deps (#763)

## 1.12.2

- Fix (`@grafana/faro-web-sdk`): Update Faro log parsing in console instrumentation to use Faro's
  default log parser (#745)

## 1.12.1

- Fix (`@grafana/faro-web-sdk`): Guard console instrumentation stringifier against circular object
  references for non-error logs (#742)

## 1.12.0

- Fix (`@grafana/faro-web-sdk`): Guard user session stringifier against circular object references (#715)
- Fix (`@grafana/faro-web-sdk`): Prevents circular references in objects sent via `console.error`
  messages (#730)

- Refactor (`@grafana/faro-web-sdk`): Provide config option to send log messages for console.error
  calls (#731)

- Feat (`@grafana/faro-web-sdk`): Provide a `getIgnoreUrls()` function to easily retrieve the
  configured ignoreUrls (#732)

## 1.11.0

- Improvement (`@grafana/faro-web-sdk`): The console instrumentation now sends an `Error` signal
  instead of a `Log` signal for `console.error()` calls (#703).
- Improvement (`@grafana/faro-web-sdk`): The resource timings instrumentation now includes `ttfb`
  (Time to First Byte) and `visibilityState` in `faro.performance.resource` timings (#708).
- Deps (`@grafana/faro-*`): Minor dependency updates.

## 1.10.2

- Fix (`@grafana/faro-web-tracing`): Enhance the xhr instrumentation to handle both URL objects and
  strings seamlessly (#695).

## 1.10.1

- Improvement (`@grafana/faro-web-sdk`): Isolated Faro instances now exclude the default collector
  URLs of other instances by default (#684).
- Improvement (`@grafana/faro-web-sdk`): The `pushError` API now automatically includes `error.cause`
  in the Faro exception context (#688).

- Fix (`@grafana/faro-transport-otlp-http [experimental]`): add `service.namespace` attribute if set
  (#687).

### Breaking

- Improvement (`@grafana/faro-transport-otlp-http [experimental]`): update semantic attributes
  for browser (#684).
  - `browser.user_agent` is replaced by `user_agent.original`
  - `browser.os` is replaced by `browser.platform`

## 1.10.0

- Improvement (`@grafana/faro-web-sdk`): don't automatically send a `view_change` event for the default
  view (#647)

- Dependencies (`@grafana/faro-web-tracing`): upgrade otel deps (#670)
  - Note: some attributes have been changed due to otel semantic attributes spec or are now aligned
    with it. For the web-tracing package we provide both attribute versions for now:
    - `deployment.environment` is now deprecated and will be replaced by
      `deployment.environment.name`.
    - `session_id` is now deprecated and will be replaced by `session.id`
- Dependencies (`@grafana/faro-core`): upgrade otel deps (#670).

### Breaking

- Dependencies (`@grafana/faro-transport-otlp-http [experimental]`): upgrade otel deps (#670)
  - Note: some attributes have been changed due to otel semantic attributes spec:
    - `enduser.id` is replaced by `user.id`
    - `enduser.name` is replaced by `user.username`,
    - `enduser.email` is replaced by `user.email`,
    - `enduser.attributes` is replaced by `user.attributes`,
    - `http.url` is replaced by `url.full`
    - `deployment.environment` is replaced by `deployment.environment.name`

## 1.9.1

- Fix (`@grafana/faro-transport-otlp-http [experimental]`): Properly consume response body (#664).

## 1.9.0

- Improvement (`@grafana/faro-web-sdk`): Provide and option to pass a correction timestamp via the
  Faro API (#658).

- Fix (`@grafana/faro-web-sdk`): Adjust the timestamp of a navigation or resource event to reflect
  the actual time the event occurred, rather than the signal creation time. (#658).

- Improvement: (`@grafana/faro-web-tracing`) The underlying XHR and Fetch instrumentation are now
  configured to ignore network events by default. This behavior can be enabled back through the
  options in the WebTracing class.

## 1.8.2

- Improvement (`@grafana/faro-web-tracing`): ensure that span status is always set to error for
  erroneous xhr requests (#644).

## 1.8.1

- Improvement (`@grafana/faro-web-tracing`): ensure that span status is always set to error for
  erroneous fetch requests (#641).

## 1.8.0

- Feature (`@grafana/faro-web-sdk`): track `web vitals` attribution (#595).
- Feature (`@grafana/faro-web-sdk`): set span context for navigation events (#608).
- Feature (`@grafana/faro-react`): add helper functions to initialize React Router integration (#622).

- Improvement (`@grafana/faro-web-sdk`): Auto extend a session if the Faro receiver indicates that a
  session is invalid (#591).
- Improvement (`@grafana/faro-web-tracing`): provide the `app.namespace` attribute in the app meta
  which is attached as `service.namespace` to the resource attributes object (#627).

- Dependencies (`@grafana/faro-web-tracing`): upgrade otel deps (#621).
- Dependencies (`@grafana/faro-core`): upgrade otel deps (#621).
- Dependencies (`@grafana/faro-transport-otlp-http [experimental]`): upgrade otel deps (#621).

- Fix (`@grafana/faro-react`): Mark `react-router-dom` peer dependency as optional (#617).

## 1.7.3

- Feature (`@grafana/faro-core`): source map uploads - add `bundleId` to the `MetaApp` `Meta` object
  (#476).
- Feature (`@grafana/faro-web-sdk`): track window dimensions via the `browser meta` (#594).
- Feature (`@grafana/faro-web-sdk`): If `logArgsSerializer` is set in the config
  of `initializeFaro`, it will be forwarded to the core (#589).

## 1.7.2

- Fix (`@grafana/faro-react`): Fixed a type issue in react v6 router dependencies (#585).

## 1.7.1

- Improvement (`@grafana/faro-core`): Config has now a parameter `logArgsSerializer` to set a custom serializer for
  log arguments (#564). This is useful if log message args are complex and might produce `[object Object]` in the logs.
- Fix (`@grafana/faro-web-tracing`): Fix an import issue causing builds to fail (#581).
- Fix (`@grafana/faro-react`): Fix type issues in react data route wrapper `withFaroRouterInstrumentation` (#584).

## 1.7.0

- Improvement (`@grafana/faro-web-sdk`): provide option to globally
  exclude endpoint URLs from being tracked. This applies to the following instrumentations:
  performance, xhr, fetch and web-tracing (#554).
- Update (`faro demo`): Update Demo to pin docker images and replace Cortex by Mimir (#563).
- Improvement (`faro demo`): Migrate demo Grafana agent to Grafana alloy

## 1.6.0

- Docs(`@grafana/faro-web-sdk`, `@grafana/faro-web-tracing`): Remove pre-release warning (#550).
- Improvement (`@grafana/faro-web-tracing`): Remove redundant DocumentLoadInstrumentation.
  Faro tracks page load data by default (#551).
- Improvement(`@grafana/faro-web-sdk`): Performance instrumentation only tracks resource entries initiated
  by calls to the `fetch` method or `xhr-html requests`. To track all resource entries set
  `trackResources: true` (#560).

## 1.5.1

- Feature(`@grafana/faro-web-sdk`): Add parsing time to FaroNavigationTiming (#541).
- Improvement ()(`@grafana/faro-web-sdk`): Get rid of structureClone. It caused breakage in some
  sandboxed environments because of injected proxy objects (#536).
- Feat(`@grafana/faro-web-sdk`): Add K6 test ID to K6 meta if available in window.k6 object (#531).

## 1.5.0

- Feat(`@grafana/faro-web-sdk`): Add responseStatus to performance events (#526).
- Fix (`@grafana/faro-web-sdk`): Faro updates sessions in an infinite loop if DOM Storage is not
  available (#519).
- Feat (`@grafana/faro-react`): Support instrumenting React Router v6 data routers (#518).

## 1.4.2

- Fix (`@grafana/faro-web-sdk`): Session started timestamp was reset on page-loads (#513).
- Fix (`@grafana/faro-web-tracing`): `faro.trace.*` attached spanContext from active span instead of
  the respective child span (#510).
- Feat (`@grafana/faro-web-sdk`): Faro APIs now support adding a custom traceId and spanId to
  signals (#510).

## 1.4.1

- Improvement (`@grafana/faro-web-tracing`): Dedupe Faro trace events (#507).

## 1.4.0

- Feat (`@grafana/faro-web-sdk`): Enable Faro Navigation and Resource timings instrumentation by default (#482).
- Improvement (`@grafana/faro-web-tracing`): Send a dedicated Faro event for traces of kind=client (#499).

## 1.3.9

- Improvement (`@grafana/faro-web-sdk`): add `duration` property in `faro.performance.resource` timings and
  rename property `totalNavigationTime` to `duration` in `faro.performance.navigation` timings (#490).
- Fix (`@grafana/faro-web-sdk`): crash when navigator.userAgentData is undefined (#494).

## 1.3.8

- Deps (`@grafana/faro-web-tracing`, `@grafana/faro-core`): Update OpenTelemetry dependencies (#475).

## 1.3.7

- Improvement (`@grafana/faro-web-sdk`): add response time to performance timings (#465).
- Deps (`@grafana/faro-web-tracing`): Update `instrumentation-document-load` which prevents build.
  from breaking (#467).

## 1.3.6

- Feature preview (`@grafana/faro-web-sdk`): instrument navigation and resource timings. As long as
  this feature is in preview it is disabled by default (#434)
- Improvement (`@grafana/faro-web-tracing`): Automatically add the value of the MetaApp environment
  property to the resource attributes `deployment.environment` property (#453)
- Improvement (`@grafana/faro-web-sdk`): change storage key prefix for Faro session to use reverse domain
  notation (#432)
- Fix (`@grafana/faro-core`): make check for presence of Event more robust (#436)

## 1.3.5

- Fix (`@grafana/faro-web-sdk`): Multiple session_extend events were emitted if multiple
  browsing contexts were open when a session was auto-extended (#428)
- Fix (`@grafana/faro-web-sdk`): guard against missing `isSampled` (#425)

## 1.3.4

- Fix (`@grafana/faro-web-sdk`): `generateSessionId()` was executed twice (#423)

## 1.3.3

- Fix (`@grafana/faro-web-sdk`): user defined session attributes added during initialize were not
  picked up (#420)
- Feat (`@grafana/faro-web-sdk`): provide custom `generateSessionId()` function which Faro will use
  instead of the internal sessionId generator if configured (#421).

## 1.3.2

- Fix (`@grafana/faro-web-sdk`): Fixed an issue where the session meta was missing in session
  lifecyle events sent during the init phase (#417).

## 1.3.1

- Fix (`@grafana/faro-web-sdk`): Fixed an issue where the first calculated session was always part of the sample (#415).

## 1.3.0

- Deps (`@grafana/faro-react`): add missing peer dependency on `react-dom` (#400).
- Deps (`@grafana/faro-core`): remove unused `@opentelemetry/api-metrics` dependency (#401).
- Deps (`@grafana/faro-web-tracing`): remove unused `@opentelemetry/sdk-trace-base` dependency (#401).
- Fix (`@grafana/faro-web-sdk`): fixed a issue where session based sampling combined with batched mode
  lead to dropped items, even if they were part of the sample (#402).
- Fix (`@grafana/faro-web-sdk`): Cleanup up session meta before sending it to not include Faro specific
  attributes (#408).
- Breaking❗️ (`@grafana/faro-web-sdk`): The new volatile session manager is enabled by default. The
  old legacy session object is removed. This change is only breaking if you customized the old default
  session management (#412).

## 1.2.9

- Deps: upgrade OTEL dependencies, remove outdated resolutions (#391).
- Fix (Web Tracing): send otel timings, like timeUnixNano, as string instead in LongBits format (#391).
- Feat: session based sampling (#385).
- Improvement: Send better attributes with the view and route transition events to contain information about
  the previous route or view (`from*`) and the destination route or view (`to*`) (#397).
- Breaking❗️: React Instrumentation, the route transition event is renamed from `routeChange` to
  `route_change`. The `url` and `route` attributes sent with the event are renamed to `toRoute` and
  `toUrl`.(#397).

## 1.2.8

- Improvement: Custom x-faro-session-id header will now be added to legacy sessions as well (#384).
- Improvement: Lower maxSessionPersistenceTime for tracked sessions and export tooling to make it easier
  to manually remove a persisted session (#387)

## 1.2.7

- Hotfix: disable custom x-faro-session-id header for legacy sessions (#383)

## 1.2.6

- Feat: Add x-faro-session header to identify client session id to server
  for fetch and xhr instrumentations (#377)
- Improvement (): Always send x-faro-session-id header, independent of the chosen session management (#381).
- Improvement: If new session management is used, send dedicated session lifecycle events to reflect if a
  new session is started, a session is resume or extended (#380)

## 1.2.5

- Feat: New session tracking capabilities (optional, disabled by default) where users can choose to
  use tracked or volatile sessions (#374).

## 1.2.4

- Breaking: The sdk meta now only contains the version number of Faro. This is to reduce beacon payload size.
  [If users need the full data including all integrations, it can be added as outlined in the docs.](https://github.com/grafana/faro-web-sdk/blob/adda57314381c7d945d8647eee2841d173571281/docs/sources/developer/architecture/components/metas.md#L52)(#370)
- Feature: new experimental session manager which can be configured to use persistent or volatile
  sessions (#359).
- Fix: user provided session attributes were not sent (#372).

## 1.2.3

- Fix: Disable keepalive in web-sdk fetch transport when the payload length is over 60_000 (#353).
- Fix: Add 'isK6Browser' field to k6 meta object (#361).

## 1.2.0 - 1.2.2

- Feat: Detect if Faro is running inside K6 browser to distinguish between lab and field data (#263).
- Feat: Enable users to configure per-error boundary `pushError` behavior.
- Deps: Upgrade project to use the current Node LTS version (lts/hydrogen, v18)
- Deps: Dependency updates
- Deps: CVE-2023-45133 - Babel vulnerable to arbitrary code execution when compiling specifically
  crafted malicious code

## 1.2.0

- Feat: Enable users to add contextual attributes to measurement API payload ([#254](https://github.com/grafana/faro-web-sdk/issues/254))

## 1.1.4

- Fix: CVE-2022-25878 - protobufjs Prototype Pollution vulnerability (#249)

## 1.1.3

- Fix: Update opentelemetry packages used by the Web-Tracing-Instrumentation to address
  [CVE-2023-38704](https://nvd.nist.gov/vuln/detail/CVE-2023-38704)
  ([#242](https://github.com/grafana/faro-web-sdk/pull/242))

## 1.1.2

- Fix: fix CVE-2023-32731 by forcing all dependencies to use grpc-js ^1.8.17.

## 1.1.1

- Remove: Remove OTel user-interaction instrumentation from the default set (#215)

## 1.1.0

- Add: add option to provide additional error context in `pushError` api.
- Fix: Use `globalThis` instead of `global` or `window` in case the SDK is used in webworkers.
- Add: Add batch execution support for transports in core.
- Add: Transport.send now accepts a list of items to be sent instead of a single item.
- Update: Update Vite version in Demo app
- Add: Experimental instrumentation package for fetch

## 1.0.3 - 1.0.5

- Add: Config option to include URLs for which requests shall have tracing headers added.
- Fix: TracingInstrumentation broke fetch requests with relative URLs are broken on sub-pages.
- Fix: Missing destructuring assignment in Browser quick start tutorial.
- Fix: Demo app crashes when user has an ad-blocker activated.

## 1.0.1 - 1.0.2

- Have FetchTransport consume response body. Otherwise requests are not considered closed
- Fix a bug where View and Session Instrumentation had wrong version applied
- Use Change to use the new functions names from WebVitals instead of the deprecated ones

## 1.0.0

- Fix circular dependency in the `core` package
- Added export for the `Extension` interface in `core`, `web-sdk` and `react` packages
- Added export for `genShortID` function in `core`, `web-sdk` and `react` packages
- Fixed span timings
- Updated dependencies
- Remove `started` property from `MetaSession` interface

## 1.0.0-beta6

- **Breaking change** Instrumentations and transports no longer receive a `faro` instance and they should not rely on
  the global `faro` instance as it would break the isolation mode. Various APIs are passed individually (i.e.
  `this.api` vs `this.faro.api`, `this.unpatchedConsole` vs `this.faro.unpatchedConsole`)
- Remove internal references to global Faro object
- Add view meta
- Updated dependencies

## 1.0.0-beta5

- Remove type module from package.json in web-tracing package

## 1.0.0-beta4

- Add support for CDN
- Updated dependencies
- Boilerplate updates
- Improve final build

## 1.0.0-beta3

- **Breaking change** No longer supports sending traces to Grafana Agent < 0.29.0.
- Fix bug where if multiple instances of a transport class where configured, only one would be used
- Added `EventAttributes` export
- Updated dependencies
- Enabled inline source maps

## 1.0.0.beta1, 1.0.0.beta2 (2022-10-31)

- Rename to "Faro Web SDK"

## 0.5.0 (2022-10-25)

- Added basic session tracking: web SDK automatically creates new session id when agent is initialized.
  `SessionInstrumentation` that sends `session_start` event on initialization or when new session is set.
  `SessionProcessor` for OTel that will add `session_id` attribute to every span if available.
- Added `agent.api.pushEvent` method for capturing RUM events.
- `FetchTransport` will back off after receiving 429 Too Many Requests response. Events will be dropped during backoff period.
  Backoff period respects `Retry-After` header if present.
- Limit the number of spans sent by OpenTelemetry at once to 30.
- Updated dependencies.
- React basic instrumentation via `@grafana/agent-integration-react`.
- Added a deduplication filter to prevent same message being reported multiple times.
- Added debugging features to the agent.
- `initializeAgent` was renamed to `initializeGrafanaAgent`.
- Re-export everything from `@grafana/agent-core` to `@grafana/agent-web` and `@grafana/agent-integration-react`.
- Prevent multiple global instances of the agent from running at the same time.

## 0.4.0 (2022-06-30)

- Added `agent.pause()` and `agent.unpause()` to be able to temporarily stop.
  ingesting events.

## 0.3.0 (2022-06-16)

- Updated build: packages will be published with a build targeting es5 with common-js modules, and a build targeting
  ES6 with ECMAScript modules.
- `agent.api.pushError` method to push `Error` objects directly.

## 0.2.0 (2022-06-03)

- Open Telemetry tracing integration via `@grafana/agent-tracing-web`.
- Option to filter errors using `ignoreErrors` configuration option.
- Simplified `initializeAgent()` method specifically for web apps in `@grafana/agent-web`.

## 0.1.2 - 0.1.6

- Messing about with CI/CD :-).

## 0.1.1 (2022-05-06)

- Update readme for core and web packages with relevant info.

## 0.1.0 (2022-05-06)

- Initial development version.
