# Changelog

## [0.5.3](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.5.2...v0.5.3) (2026-12-23)


### Performance Improvements

* cut JSONL log parsing time 6-20x with byte fast paths and worker pool ([#16](https://github.com/HansKristoffer/llm-usage-extraction/issues/16)) ([bc74edb](https://github.com/HansKristoffer/llm-usage-extraction/commit/bc74edb88089ad80ec06a14265530f1291126057))

## [0.5.2](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.5.1...v0.5.2) (2026-11-26)


### Bug Fixes

* **antigravity:** read the conversations of each Antigravity T3 Code runs ([#14](https://github.com/HansKristoffer/llm-usage-extraction/issues/14)) ([3d98696](https://github.com/HansKristoffer/llm-usage-extraction/commit/3d9869638651ff6556821757c6941bdb8d33e571))

## [0.5.1](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.5.0...v0.5.1) (2026-11-26)


### Bug Fixes

* **antigravity:** read the Antigravity CLI's conversations too ([dff3198](https://github.com/HansKristoffer/llm-usage-extraction/commit/dff31984bdb12a0088a9dfd853d7236f02ae8310))
* **antigravity:** read the Antigravity CLI's conversations too ([3ba6d9f](https://github.com/HansKristoffer/llm-usage-extraction/commit/3ba6d9fce842b57870db13c4090cb168cb80eee6))

## [0.5.0](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.4.0...v0.5.0) (2026-11-21)


### Features

* read Antigravity usage ([#10](https://github.com/HansKristoffer/llm-usage-extraction/issues/10)) ([d818c0f](https://github.com/HansKristoffer/llm-usage-extraction/commit/d818c0f6939b10755b872ff057969272d331b963))

## [0.4.0](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.3.1...v0.4.0) (2026-11-11)


### Features

* read OpenCode usage from its SQLite database ([#8](https://github.com/HansKristoffer/llm-usage-extraction/issues/8)) ([a376956](https://github.com/HansKristoffer/llm-usage-extraction/commit/a37695653edf0851d3ec36cb43e0ef0e6c545444))

## [0.3.1](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.3.0...v0.3.1) (2026-10-29)


### Bug Fixes

* **cursor:** count Grok Bot usage when the model is blank ([#6](https://github.com/HansKristoffer/llm-usage-extraction/issues/6)) ([d3ad224](https://github.com/HansKristoffer/llm-usage-extraction/commit/d3ad224f566541f8989ddd24ebee2a4936a9affb))

## [0.3.0](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.2.0...v0.3.0) (2026-10-27)


### Features

* read team-billed Cursor usage the signed-in user owns ([#4](https://github.com/HansKristoffer/llm-usage-extraction/issues/4)) ([d353f7c](https://github.com/HansKristoffer/llm-usage-extraction/commit/d353f7cab7584c819732e4883ac5566299ce4fa3))

## [0.2.0](https://github.com/HansKristoffer/llm-usage-extraction/compare/v0.1.0...v0.2.0) (2026-10-26)


### Features

* read Cursor usage from Cursor's dashboard ([#2](https://github.com/HansKristoffer/llm-usage-extraction/issues/2)) ([eddd731](https://github.com/HansKristoffer/llm-usage-extraction/commit/eddd7316c8e232e5142144749d9421fc71e1dd21))


### Bug Fixes

* sync parsers and paths with tokenmaxxing ([#1](https://github.com/HansKristoffer/llm-usage-extraction/issues/1)) ([c93d754](https://github.com/HansKristoffer/llm-usage-extraction/commit/c93d7548d51b56c0dfabad4550b4360c106a40a2))
