# pi-acp test fixtures

`0.0.35/` is an unmodified copy of the npm package `pi-acp@0.0.35`, the release
Cliora's Pi adapter was checked against. It is committed so the patch in
`src-tauri/src/adapters/pi/bridge/patch.json` can be applied to the exact bytes
the launcher verifies, offline and on every platform.

Only the bundle's location differs from the published package: this repository
ignores `dist/` as a build output, so the fixture keeps the entry under
`bundle/index.js`. The fixture `package.json` points `main`, `bin`, `files` and
the `start` script there, while `patch.json` records both names —
`upstream.path` = `bundle/index.js` for this fixture and
`upstream.install_path` = `dist/index.js` for a real npm installation, which the
launcher reads. Nothing outside the fixture was changed by this move.

- Upstream: `pi-acp@0.0.35` (`https://www.npmjs.com/package/pi-acp`,
  `https://github.com/svkozak/pi-acp`), MIT licensed; `LICENSE` is the package's
  own licence file.
- Recorded digests (also in `patch.json`, and identical for both paths):
  - `bundle/index.js` (installed as `dist/index.js`) —
    `4d5d0c8e992c3e7b86eede71acc004fe5838153598f44c946153a7db9d94ba2e`
  - patched `pi-acp-bridge.mjs` —
    `2144b6864ef73fbe02f6fb08426814b1cccf74ddaa1e2aa8b2eb5a48ac490432`
- Only `package.json`, `bundle/index.js` and `LICENSE` are kept; the source map
  and the README are dropped because nothing reads them.

`harness/` holds the test-only pieces that let the patched bundle run as a real
ACP agent:

- `agent-sdk/` and `cross-spawn/` are minimal stand-ins for the two runtime
  imports of the bundle. `agent-sdk` implements only `ndJsonStream`,
  `AgentSideConnection` (`sessionUpdate`, `requestPermission`, `extMethod`,
  request/notification dispatch) and `RequestError`, following the
  `@agentclientprotocol/sdk` 0.26 definitions the bundle was built against.
  Cliora does not depend on that package, and the browser/Rust suites must not
  need it.
- `fake-pi.mjs` speaks the Pi RPC subprotocol: it answers the commands the
  bridge needs to create a session, replays a scripted event list, and records
  every `extension_ui_response` it receives. It never runs a model.

`tests/native/pi-acp-bridge.test.mjs` applies `patch.json`, starts the patched
bundle with these stand-ins, and asserts what Pi receives and what the ACP client
is asked. The unpatched bundle is run once to show the fixture is meaningful:
there `input`/`editor` are cancelled and no form is requested.

## Running against a real bridge

The fixture above cannot become `supported` on its own: it proves the patch and
the JSON shapes, not a real Pi or a real model. Real verification needs:

1. `npm install -g pi-acp@0.0.35` and a working `pi` (`pi --version`), plus an
   authenticated provider or account, because a real prompt spends inference.
2. A Pi session that raises `input`/`editor` (an extension calling `ctx.ui.input`
   or `ctx.ui.editor`), a `select` with an "Other" option, and a tool that uses
   `ctx.executeTool` for the nested case.
3. Cliora's own launch: the private copy lands in
   `~/.cliora/pi-bridge/pi-acp-0.0.35-<digest>` and the ACP plan starts
   `node <copy>/pi-acp-bridge.mjs` with `PI_ACP_PI_COMMAND` set to the selected
   `pi`. Nothing under the npm prefix is written.

Until that is run and recorded, the Pi ACP entry stays `unverified` and the
adapter's reason says so. A mismatch at any gate (version, upstream digest,
patched digest, missing `node`, unlinkable dependency) refuses the launch with
the specific reason and the upgrade/terminal entries instead of running the
unpatched bridge.
