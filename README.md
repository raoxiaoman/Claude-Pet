# Claude-Pet · Graphite Gundam Edition

A floating macOS companion for Claude Code. See which sessions are working, which need permission, and which have finished without switching back to the terminal.

This public fork of [amsminn/Claude-Pet](https://github.com/amsminn/Claude-Pet) is based on upstream `v0.3.15`. The custom changes live on [`custom/graphite-gundam`](https://github.com/raoxiaoman/Claude-Pet/tree/custom/graphite-gundam). The app is still called **Claude-Pet**: Gundam is an optional character, not the app's identity.

## What this fork changes

- **Multi-session panel:** a compact list shows each session once, with details for the selected session. Pending permissions appear first, and the queue shows how many are waiting.
- **Permission controls:** the deny and allow-once buttons stay visible while long commands scroll separately. When the matching command completes in the original terminal or the request disconnects, the pet clears the stale prompt. Clearing a prompt is not treated as approval.
- **Graphite Gundam animations:** dim breathing eyes at rest, brighter eyes on hover, directional running while dragged, and a dual-sword work loop with an eye sweep on its first cycle. Pending requests get an amber waiting effect, and an explicit allow from the pet triggers a short confirmation animation.
- **App appearance:** common UI labels default to Simplified Chinese, and the macOS app icon uses a character-independent terminal design.

## Run from source on macOS

The upstream installer installs the original project, not this edition. To run the fork, check out its custom branch explicitly:

```bash
git clone --branch custom/graphite-gundam https://github.com/raoxiaoman/Claude-Pet.git
cd Claude-Pet
npm ci
npm run dev
```

By default the app registers loopback HTTP hooks in `~/.claude/settings.json` for live Claude Code sessions. If you only want to preview the panel with sample activity, launch without registering hooks:

```bash
CLAUDE_PET_NO_HOOKS=1 CLAUDE_PET_DEMO=graphite npm run dev
```

### Use a custom character

Claude-Pet discovers compatible pets under `~/.codex/pets/` and loads the first discovered pet at launch. A pet directory contains `pet.json` and the spritesheet referenced by `spritesheetPath`. Without a usable local pet, the app falls back to 🐾.

The Gundam-specific overlays are included in the source, but the complete standalone Codex pet pack is not distributed here. Those overlays activate only when the loaded pet has the manifest ID `sd-gundam-graphite`. The demo command simulates session activity; it does not install or select a character. See the [asset format reference](docs/02-asset-compat/codex-pet-assets.md) for the supported atlas layout.

### Package locally

```bash
npm run dist -- --mac --publish never
```

This writes a macOS ZIP to `dist/` without publishing a release. The packaged app still checks **upstream** for releases by default. To avoid replacing your custom build with an upstream release, don't use the in-app update button; launch with `CLAUDE_PET_NO_UPDATE_CHECK=1` to disable the check for that process.

## Development

```bash
npm run typecheck
npm test
npm run build
```

The app uses Electron, TypeScript, and electron-vite. Claude Code sends session events and blocking permission requests to a server on `127.0.0.1`. The renderer shows session state and sends explicit permission decisions back to the main process through IPC.

Start with the [technical documentation index](docs/README.md) or the [hook protocol](docs/05-claude-integration/claude-code-hooks.md). The original prototype and screenshots document the upstream design; they do not show this fork's current panel.
