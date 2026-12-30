# Changelog

## [3.4.1](https://github.com/PersistentJZH/dsh-cobot/compare/v3.4.0...v3.4.1) (2026-12-30)


### Bug Fixes

* preserve conditional handoffs, correct memory and speed up CoBot updates ([#78](https://github.com/PersistentJZH/dsh-cobot/issues/78)) ([6acaf73](https://github.com/PersistentJZH/dsh-cobot/commit/6acaf73df48d89bd72515e37b3984479eb72fa71))
* share personal memory in private chats and improve message queues and scrolling ([#80](https://github.com/PersistentJZH/dsh-cobot/issues/80)) ([bc42812](https://github.com/PersistentJZH/dsh-cobot/commit/bc42812943fd625a85665e0d12065860ae31717e))

## [3.4.0](https://github.com/PersistentJZH/dsh-cobot/compare/v3.3.0...v3.4.0) (2026-12-29)


### Features

* add bot cleanup previews, per-assistant skills and DSH 0.4.0-rc.2 support ([#75](https://github.com/PersistentJZH/dsh-cobot/issues/75)) ([261f884](https://github.com/PersistentJZH/dsh-cobot/commit/261f8845a2800c0207d2817802de4b70bf3f153a))


### Bug Fixes

* **memory:** check cold log size before conversation search ([#71](https://github.com/PersistentJZH/dsh-cobot/issues/71)) ([c8ac8e3](https://github.com/PersistentJZH/dsh-cobot/commit/c8ac8e3441e1f7da45c72707a95af642ea7d7f9e))

## [3.3.0](https://github.com/PersistentJZH/dsh-cobot/compare/v3.2.0...v3.3.0) (2026-12-28)


### Features

* **mobile:** show read-only CoBot assignments and cache the inbox on reconnect ([#65](https://github.com/PersistentJZH/dsh-cobot/issues/65)) ([3baa22b](https://github.com/PersistentJZH/dsh-cobot/commit/3baa22bcf60b3ba465b4c071142d7c0ccd1116db))
* **mobile:** swipe right to go back from chats, search and detail pages ([#69](https://github.com/PersistentJZH/dsh-cobot/issues/69)) ([2df1042](https://github.com/PersistentJZH/dsh-cobot/commit/2df1042da7e8c3a0e5c501cc7d242cb60181e16c))


### Bug Fixes

* **mobile:** align search focus rings with rounded fields ([#68](https://github.com/PersistentJZH/dsh-cobot/issues/68)) ([d660024](https://github.com/PersistentJZH/dsh-cobot/commit/d660024fe26c143144b6799308e3a49997bcaa43))

## [3.2.0](https://github.com/PersistentJZH/dsh-cobot/compare/v3.1.0...v3.2.0) (2026-12-28)


### Features

* **cobot:** add trusted mobile reconnect and improve team workflows ([#62](https://github.com/PersistentJZH/dsh-cobot/issues/62)) ([cb396ce](https://github.com/PersistentJZH/dsh-cobot/commit/cb396ce5d5e8b5065f68eafb511be1197f7e9269))

## [3.1.0](https://github.com/PersistentJZH/dsh-cobot/compare/v3.0.0...v3.1.0) (2026-12-27)


### Features

* **cobot:** improve bot dispatch, group replies, and activity reports ([#60](https://github.com/PersistentJZH/dsh-cobot/issues/60)) ([ec34aae](https://github.com/PersistentJZH/dsh-cobot/commit/ec34aae65da1f1ddfb9a3f09959b3dfd4ae0541a))
* **cobot:** unify task handoff, bot dispatch, and mobile access ([#61](https://github.com/PersistentJZH/dsh-cobot/issues/61)) ([d7d6bb6](https://github.com/PersistentJZH/dsh-cobot/commit/d7d6bb6865341169ba353581ec0ad979e73d101c))
* **ui:** introduce the CoBot logo and a monochrome sidebar icon ([#58](https://github.com/PersistentJZH/dsh-cobot/issues/58)) ([dd0ee92](https://github.com/PersistentJZH/dsh-cobot/commit/dd0ee9236b625d47b03255af457a833695b90e76))

## [3.0.0](https://github.com/PersistentJZH/dsh-cobot/compare/v2.0.1...v3.0.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **cobot:** Install dsh-cobot and disable the previous plugin. CoBot starts with an independent data directory. Previous memories, tasks and settings stay in their original location and are not imported.

### Features

* **bond:** show live assistant progress and improve memory job recovery ([#53](https://github.com/PersistentJZH/dsh-cobot/issues/53)) ([8a1e722](https://github.com/PersistentJZH/dsh-cobot/commit/8a1e722e524195234978206bd232217f8b9d8445))
* **cobot:** launch DSH CoBot with task orchestration, bot teams and mobile access ([#56](https://github.com/PersistentJZH/dsh-cobot/issues/56)) ([13a12a8](https://github.com/PersistentJZH/dsh-cobot/commit/13a12a82b944f360197f5af34d4adc3407ceb8e1))

## [2.0.1](https://github.com/PersistentJZH/dsh-memory-bond/compare/v2.0.0...v2.0.1) (2026-12-20)


### Bug Fixes

* **ui:** center the Settings gear and reduce Markdown preview text to 15px ([#51](https://github.com/PersistentJZH/dsh-memory-bond/issues/51)) ([28aec22](https://github.com/PersistentJZH/dsh-memory-bond/commit/28aec225fdd73f7fcef4fe012668c9c045ef0d3c))

## [2.0.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.5.2...v2.0.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **memory:** Require DSH ^0.3.0-rc.4. The first Markdown setup skips legacy notes, tasks and settings and leaves earlier DSH chats unindexed.

### Features

* add skill learning, Bond review reminders and read-only MCP access ([#46](https://github.com/PersistentJZH/dsh-memory-bond/issues/46)) ([241e945](https://github.com/PersistentJZH/dsh-memory-bond/commit/241e9450673c99eb650bcdd8acc001f618578447))
* **bond:** support confirmed Feishu replies and GitHub actions in chat ([#47](https://github.com/PersistentJZH/dsh-memory-bond/issues/47)) ([7982463](https://github.com/PersistentJZH/dsh-memory-bond/commit/7982463ad3befa36564d59d58b6aa783d5ac22ca))
* **memory:** move memory to Markdown and add the Bond assistant ([#44](https://github.com/PersistentJZH/dsh-memory-bond/issues/44)) ([a957b4c](https://github.com/PersistentJZH/dsh-memory-bond/commit/a957b4c231202f635bb750af70f444cfc3869bf1))


### Bug Fixes

* **bond:** make scheduled follow-ups, project handoffs and memory recovery reliable ([#48](https://github.com/PersistentJZH/dsh-memory-bond/issues/48)) ([28a0dde](https://github.com/PersistentJZH/dsh-memory-bond/commit/28a0dde0869e1428093ac2b698bc51df18085534))
* **bond:** preserve acceptance checks, context and follow-up results ([#50](https://github.com/PersistentJZH/dsh-memory-bond/issues/50)) ([00c7756](https://github.com/PersistentJZH/dsh-memory-bond/commit/00c775610beda541d4dfc5d630a29862c356f072))
* **bond:** use confirmed connector results for follow-ups and drafts ([#49](https://github.com/PersistentJZH/dsh-memory-bond/issues/49)) ([203bfed](https://github.com/PersistentJZH/dsh-memory-bond/commit/203bfed2bb835aad9b262593a4fd56dde1758fa2))

## [1.5.2](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.5.1...v1.5.2) (2026-12-13)


### Bug Fixes

* **ui:** accept the Desktop app's unbound owner peer ([#42](https://github.com/PersistentJZH/dsh-memory-bond/issues/42)) ([a7dec10](https://github.com/PersistentJZH/dsh-memory-bond/commit/a7dec102e94016bc7df4256cfe63016ef0840c62))

## [1.5.1](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.5.0...v1.5.1) (2026-12-13)


### Bug Fixes

* **release:** isolate model checks from cached optional dependencies ([#40](https://github.com/PersistentJZH/dsh-memory-bond/issues/40)) ([e55fe91](https://github.com/PersistentJZH/dsh-memory-bond/commit/e55fe9194a0359bd337dd8d30bd855a073b96f86))

## [1.5.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.4.0...v1.5.0) (2026-12-13)


### Features

* **dsh:** support DeepSeek Harness 0.3 alongside 0.2 ([#39](https://github.com/PersistentJZH/dsh-memory-bond/issues/39)) ([d32cfab](https://github.com/PersistentJZH/dsh-memory-bond/commit/d32cfab9efe4b48ca8096a1149701f746ee0e16f)), closes [#38](https://github.com/PersistentJZH/dsh-memory-bond/issues/38)
* **memory:** add normal, read-only, and temporary project memory modes ([#36](https://github.com/PersistentJZH/dsh-memory-bond/issues/36)) ([7f27a88](https://github.com/PersistentJZH/dsh-memory-bond/commit/7f27a883fc2ba94958485d130172f778a0b780ef))
* **memory:** install semantic models by default and report index progress ([#32](https://github.com/PersistentJZH/dsh-memory-bond/issues/32)) ([55c91ab](https://github.com/PersistentJZH/dsh-memory-bond/commit/55c91ab0e53147665e71bf4e972cd540fe32040b))


### Bug Fixes

* **memory:** keep semantic recall stable across file anchor renames ([c7842ae](https://github.com/PersistentJZH/dsh-memory-bond/commit/c7842ae8f44a3aa96457b3e474628a7b69e8f4af)), closes [#25](https://github.com/PersistentJZH/dsh-memory-bond/issues/25)
* **memory:** preserve English semantic recall for Chinese file anchors ([#37](https://github.com/PersistentJZH/dsh-memory-bond/issues/37)) ([c7842ae](https://github.com/PersistentJZH/dsh-memory-bond/commit/c7842ae8f44a3aa96457b3e474628a7b69e8f4af))

## [1.4.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.3.0...v1.4.0) (2026-12-11)


### Features

* **memory:** clarify saved memories and recall them in context ([#28](https://github.com/PersistentJZH/dsh-memory-bond/issues/28)) ([c8feef2](https://github.com/PersistentJZH/dsh-memory-bond/commit/c8feef2ccd3fcc6b586596a63bb8bb70ec3680ea))


### Bug Fixes

* **i18n:** match plugin titles to the Memory settings label ([#26](https://github.com/PersistentJZH/dsh-memory-bond/issues/26)) ([7ea2971](https://github.com/PersistentJZH/dsh-memory-bond/commit/7ea29719622227d41f9e7951c837307a4d7867d4))

## [1.3.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.2.1...v1.3.0) (2026-12-07)


### Features

* **memory:** improve cross-session recall and link answers to source messages ([#21](https://github.com/PersistentJZH/dsh-memory-bond/issues/21)) ([b9fa8f4](https://github.com/PersistentJZH/dsh-memory-bond/commit/b9fa8f44e5f3987e253a526bcf9152c45b437579))

## [1.2.1](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.2.0...v1.2.1) (2026-12-06)


### Bug Fixes

* **ui:** refresh the English and Chinese plugin listings ([#18](https://github.com/PersistentJZH/dsh-memory-bond/issues/18)) ([d347096](https://github.com/PersistentJZH/dsh-memory-bond/commit/d3470960a98326322bb10af450adef0949b32dc4))

## [1.2.0](https://github.com/PersistentJZH/dsh-memory-bond/compare/v1.1.0...v1.2.0) (2026-12-06)


### Features

* hand off unfinished tasks between project sessions ([#12](https://github.com/PersistentJZH/dsh-memory-bond/issues/12)) ([56c26fa](https://github.com/PersistentJZH/dsh-memory-bond/commit/56c26fa2d28f27a1ea34f10c0881f3f0881ce28a))


### Bug Fixes

* **ui:** simplify memory sources and truncate collapsed titles ([#13](https://github.com/PersistentJZH/dsh-memory-bond/issues/13)) ([ee94ffe](https://github.com/PersistentJZH/dsh-memory-bond/commit/ee94ffef68c49de8243a19370509cfdf01a70147)), closes [#11](https://github.com/PersistentJZH/dsh-memory-bond/issues/11)

## 1.1.0 (2026-12-05)


### Features

* add local snapshots, scheduled backups and encrypted cross-device transfers ([#4](https://github.com/PersistentJZH/dsh-memory-bond/issues/4)) ([79e3719](https://github.com/PersistentJZH/dsh-memory-bond/commit/79e371937bcc598b14491b1596310a3554b8180d))
* check competing memory conditions before recalling an action ([#3](https://github.com/PersistentJZH/dsh-memory-bond/issues/3)) ([79e3719](https://github.com/PersistentJZH/dsh-memory-bond/commit/79e371937bcc598b14491b1596310a3554b8180d))

## 1.0.0 (2026-12-04)

Install `dsh-memory-bond` from npm using the DSH plugin manager. The core package includes local storage and keyword search. The source checkout also contains optional English and Chinese semantic search models. [npm package](https://www.npmjs.com/package/dsh-memory-bond/v/1.0.0)

- Save project agreements and profile-wide preferences with revisions and source evidence. Inspect, correct or withdraw them in Settings.
- Recall applicable agreements in the prompt or search on demand. Keyword search runs locally, with optional English and Chinese models for semantic search.
- Inspect chat receipts, review proposed imports from project instruction files, and manage records with `/project-memory`.
- Review suggested memories in **Settings → Memory**. Chat shows a shortcut for suggestions from that conversation. File imports go straight to settings and skip Markdown index links and standalone rationale paragraphs.
