# GP changelog

## [0.8.0](https://github.com/shimorojune/gp/compare/v0.7.0...v0.8.0) (2026-12-15)

### Features

* **engineer:** target coaching calls in races and before push laps ([6849be7](https://github.com/shimorojune/gp/commit/6849be7cdba83f75aedef78bd78c1427f69829ec))

## [0.7.0](https://github.com/shimorojune/gp/compare/v0.6.0...v0.7.0) (2026-12-12)

### Features

* **engineer:** gap, DRS and battery calls on the straights ([ad5b64a](https://github.com/shimorojune/gp/commit/ad5b64aec6d0d085f9d2977be5dcb0ce41c9079a))

## [0.6.0](https://github.com/shimorojune/gp/compare/v0.5.0...v0.6.0) (2026-11-28)

### Features

* **engineer:** say where the last lap lost time, only on a straight ([5bf0fa9](https://github.com/shimorojune/gp/commit/5bf0fa953a22172e167f5b2743be2d72453ab76e))

## [0.5.0](https://github.com/shimorojune/gp/compare/v0.4.2...v0.5.0) (2026-11-21)

### Features

* **desktop:** ask GP chat over all your history ([8728d90](https://github.com/shimorojune/gp/commit/8728d904ccb666c6b3ffeeef48ab66c9fce79eaa))
* **desktop:** new-season prompt, restart screen and library keys ([4e60db3](https://github.com/shimorojune/gp/commit/4e60db3ba3f56d78b02df7379b838715a569b373))

## [0.4.2](https://github.com/shimorojune/gp/compare/v0.4.1...v0.4.2) (2026-11-21)

### Bug Fixes

* **voice:** use ElevenLabs and Deepgram keys fetched after start-up ([72d36cb](https://github.com/shimorojune/gp/commit/72d36cbd3a5e812227ffa990c484b3ced5f70cfc))

## [0.4.1](https://github.com/shimorojune/gp/compare/v0.4.0...v0.4.1) (2026-11-21)

### Bug Fixes

* **desktop:** take secrets from Infisical only, no fallbacks ([2878f62](https://github.com/shimorojune/gp/commit/2878f62e8ad311fecac83d2c2b458cd19a83d079))

## [0.4.0](https://github.com/shimorojune/gp/compare/v0.3.0...v0.4.0) (2026-11-21)

### Features

* **dashboard:** move the race dashboard onto the design system ([72f535f](https://github.com/shimorojune/gp/commit/72f535f50f217429a380b42b75552604b12ef3c2))
* **desktop:** debrief library with session, weekend and car views ([61d679d](https://github.com/shimorojune/gp/commit/61d679d01df19c5fb906930ede2d251ed2ce3412))
* **desktop:** debrief library, session detail and ask-GP APIs; richer status readings ([cc03578](https://github.com/shimorojune/gp/commit/cc03578b2a024cb5c5e088565ac3c509f8fb4875))
* **desktop:** new app shell with splash, start-up checks, first run, status, settings, notes ([143c621](https://github.com/shimorojune/gp/commit/143c621e2d36f1a38a958035d91da930cc0accdb))
* **desktop:** radio and data settings, voice test, career merge ([9e2d44e](https://github.com/shimorojune/gp/commit/9e2d44ed7e90bce216716dc370c176d7aa0f9863))
* **desktop:** voice, radio and data settings ([c0581f3](https://github.com/shimorojune/gp/commit/c0581f3fb532f05ab5d9c725320543f38da820d6))
* **history:** detect flashbacks, restarts and careers; tell GP the gap since last session ([db09be9](https://github.com/shimorojune/gp/commit/db09be93ef13131b209de0ffd6d14def48dccdd6))
* **history:** Postgres as the system of record, synced from the local copy ([bf2c394](https://github.com/shimorojune/gp/commit/bf2c394ca8a1f1caeb0b0b241efe43b13ba90481))
* **history:** three-part debrief, re-filing sessions, PB in the same car ([a654b05](https://github.com/shimorojune/gp/commit/a654b05f1ce0cb016638a59f4571c279bef5488f))
* **notes:** Notes and Check tabs on the design system ([3856b3a](https://github.com/shimorojune/gp/commit/3856b3adc0bcc89bf31ff9d34b1c9d397e5e7000))
* **overlay:** radio card over the game for GP's calls and your questions ([4acf34a](https://github.com/shimorojune/gp/commit/4acf34a687c281c08587ca35076f1dffa79fa96f))
* **settings:** fetch secrets from Infisical, live status data, checks for both ([a39d015](https://github.com/shimorojune/gp/commit/a39d015e6676d57669ece7fb18e78e9c31f75a3e))
* **ui:** design system v2, carbon palette, motion language and debrief app components ([1099f8a](https://github.com/shimorojune/gp/commit/1099f8a45ef0815638d2ab45a63110f162c9854f))
* **ui:** filled text fields, joined note composer and GP mark in the header ([f49f1fc](https://github.com/shimorojune/gp/commit/f49f1fc3e581f670ab64bb25899d59f0f77093a9))

### Bug Fixes

* **desktop:** calmer start-up focus and a one-line check count ([5803f6f](https://github.com/shimorojune/gp/commit/5803f6f6fe93b8c1f4e9f6bc829faf87230f844a))
* **desktop:** start-up check wording for the new check rows ([88c4db1](https://github.com/shimorojune/gp/commit/88c4db12f82efb75d349fa2ef81bffeef996581b))
* **engineer:** debriefs only compare with sessions driven before them ([b684853](https://github.com/shimorojune/gp/commit/b684853c1ec98118ac5977f346259b43e803eb79))

## [0.3.0](https://github.com/shimorojune/gp/compare/v0.2.1...v0.3.0) (2026-11-21)

### Features

* **desktop:** pre-flight check and first-run setup ([c5bafb0](https://github.com/shimorojune/gp/commit/c5bafb037181ed9182c438208d2c213ff7da03c7))
* **desktop:** self-updater from GitHub Releases ([1bedd42](https://github.com/shimorojune/gp/commit/1bedd426de1b04136b8486a09dc145f5a1097629))

## [0.2.1](https://github.com/shimorojune/gp/compare/v0.2.0...v0.2.1) (2026-11-21)

### Bug Fixes

* **desktop:** legacy 16/32px reps in the app icon ([bd8c02d](https://github.com/shimorojune/gp/commit/bd8c02dcfae600608ced3ad100fef4059501bbd2))

## [0.2.0](https://github.com/shimorojune/gp/compare/v0.1.0...v0.2.0) (2026-11-21)

### Features

* **desktop:** radio waveform app icon ([23aaefd](https://github.com/shimorojune/gp/commit/23aaefd82cacbbebacc999fea6047aec7f9948b4))

## [0.1.0](https://github.com/shimorojune/gp/compare/v0.0.0...v0.1.0) (2026-11-21)

### Features

* **desktop:** standalone GP.app with semantic-release on GitHub ([731ba54](https://github.com/shimorojune/gp/commit/731ba54f5ec72aa541aef1d056f02e2b634ed20a))

### Bug Fixes

* **release:** pin conventionalcommits preset to v9 ([02f13ae](https://github.com/shimorojune/gp/commit/02f13aeb82abce90f8a2d371b894f640a9cdff5e))
