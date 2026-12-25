---
name: cobot-avatar-creator
description: Create, preview, validate or repair a CoBot avatar pack with a chat portrait and matching desktop pet for DeepSeek Harness. Build a local community catalog from existing packs. Use for requests about CoBot 小助手头像、动态形象、桌面宠物、角色包、社区目录、状态表情 or .cobot-avatar.zip files, from a text concept or supplied artwork.
---

# CoBot Avatar Creator

Produce an editable artwork folder, an offline HTML preview and an importable `.cobot-avatar.zip`. Work in the user's workspace. Resolve scripts relative to this skill's directory. Use Node.js 22.18 or newer. The scripts have no package dependencies.

## Prepare the pair

1. Choose a unique lowercase folder ID of 1–48 ASCII letters, digits or hyphens starting with a letter or digit. Avoid `logo`, `inkdot`, `whale-girl` and reserved device names. Keep source layers, frames and drafts outside the folder.
2. Use supplied artwork or design an original character. Create two square, transparent, **static** PNG or WebP files, ideally 256 × 256. Match colors, eyes, features and accessories between the views. If only one view is supplied, use it as the reference to draw the other. Ask for missing art if no drawing or image generation tools are available. Keep private references local unless the user authorizes sharing.
   - `portrait/idle.png` shows the face and shoulders. Let the head fill roughly three quarters of the frame. Keep the eyes legible at 22 px and leave room for ears or headwear. Check the sidebar at 40 px and the header at 48 px.
   - `pet/idle.png` shows the full body. Check that feet, tail and props stay visible during motion at the default 112 px and at 80 px.
3. The two stills form a complete pack. The catalog uses the still portrait unless a separate transparent static `preview.png` or `preview.webp` is provided at the root. For animation of recognizable third-party characters, use the user's supplied reference artwork. Keep fan art separate from public contributions unless its distribution terms are clear.
4. Use the creator's chosen author name and license. Include a plain-text `LICENSE` when available. For a private draft with no terms provided use `Local draft` and `Personal preview`. Remove metadata before sharing. Never assume permission for public distribution.

## Add expressions

Place optional files directly in `portrait/` and `pet/` using the names below with a `.png` or `.webp` extension. The creator maps each view independently into its own `idle`, `states` and `actions` fields in `avatar.json`. CoBot controls transitions. Missing expressions use that view's still. History uses the still portrait. Disabling motion keeps both views still.

| File stem | Manifest slot | Playback |
| --- | --- | --- |
| `idle` | `idle` | Required still |
| `rest` | `states.idle` | Subtle idle loop such as blinking |
| `thinking`, `speaking`, `working`, `waiting`, `sleeping` | `states` by name | Loop while preparing a reply, streaming, working in a workspace, waiting for input or sleeping |
| `greeting`, `delegated`, `success`, `error`, `petted` | `actions` by name | Play once for up to 1.6 s on welcome, handoff, completion, failure or a tap |

Start with thinking and speaking. Give the portrait a readable facial expression and the pet a matching gesture. Align eye lines and scale across frames within each view. Still expressions work too. For motion, draw separate poses, then encode aligned frames as animated WebP. Avoid flicker or large jumps.

All images must be square, 64–1024 px, at most 512 KiB each and at most 40 frames. Keep the whole folder within 2 MiB. Each view's encoded response must also fit 2 MiB, including base64 overhead and repeated references. Only include referenced PNG/WebP images, the manifest and an optional license. Exclude scripts, SVG, APNG, links, system files and external resources.

## Convert local animation sources

The optional converter needs an installed FFmpeg with `libwebp_anim`. Run it from the workspace with the original files outside the pack. Replace `$SKILL_DIR` with the skill directory. These examples cover GIF, APNG, a PNG sequence in display order and a PNG sprite sheet read left to right, top to bottom.

```sh
node "$SKILL_DIR/scripts/animate.mjs" moss/pet/rest.webp blink.gif
node "$SKILL_DIR/scripts/animate.mjs" moss/pet/success.webp --once happy.apng
node "$SKILL_DIR/scripts/animate.mjs" moss/portrait/speaking.webp --fps=6 a.png b.png c.png
node "$SKILL_DIR/scripts/animate.mjs" moss/pet/working.webp --sheet=4x2 sprites.png
```

Use 2–40 aligned frames with transparent backgrounds. Limit inputs to 16 MiB combined and 4,194,304 pixels per image, including the whole sheet. The converter fits artwork inside a 256 × 256 transparent square, preserves alpha and replaces source timing with a constant 8 fps by default. Choose 1–24 fps with `--fps`. States loop. Use `--once` for actions and keep them under 1.6 s. It rejects invalid or oversized WebP output and never overwrites files. If FFmpeg is unavailable, supply a prepared animated WebP or use a still expression.

## Build and deliver

Replace `$SKILL_DIR` with this skill's absolute directory. For a new folder containing `moss/portrait/idle.png`, `moss/pet/idle.png` and optional expressions, run the following from its parent.

```sh
node "$SKILL_DIR/scripts/create.mjs" moss 青苔 Moss "Local draft" "Personal preview"
node "$SKILL_DIR/scripts/pack.mjs" check moss
node "$SKILL_DIR/scripts/preview.mjs" moss moss.html
node "$SKILL_DIR/scripts/pack.mjs" pack moss moss.cobot-avatar.zip
```

For an existing pack, edit the `portrait` and `pet` mappings in `avatar.json`, skip creation and rerun the last three commands with fresh output names. The scripts refuse to overwrite files. Fix validation failures and rerun. If a browser is available, compare the two views side by side on light and dark backgrounds. Check the smallest sizes for clarity. Reload to replay one-shot animations.

Reply in the user's language with links to the preview, editable folder and ZIP. Distinguish still, reactive and animated artwork and mention any checks you could not run. Direct them to **CoBot assistant → Assistant settings → Appearance → Import avatar**, then have them select the imported character. Do not change the user's active profile or publish a pack unless requested.

## Build a local community catalog

When asked for a catalog, place 1–32 reviewed ZIPs together. Run the command in their folder and list the files in display order. Each pack needs a distinct ID.

```sh
node "$SKILL_DIR/scripts/catalog.mjs" catalog.json moss.cobot-avatar.zip dot.cobot-avatar.zip
```

The command validates every ZIP, reads its bilingual names, author and license, and computes SHA-256 from the exact archive bytes. It writes a new UTF-8 file up to 64 KiB with relative ZIP URLs. It never uploads anything or overwrites files. Return the local JSON and ZIP paths. To prepare an update, keep the avatar ID, rebuild its ZIP and generate a fresh catalog in a new folder.

For distribution, a maintainer can serve the JSON and unchanged ZIPs together on a trusted HTTPS origin with CORS enabled for the DSH client. Use direct public URLs without redirects, credentials, query strings or fragments. In **Appearance → Community avatars**, enter the catalog URL, load it and choose an individual pack to install or update. The digest checks that the download matches that catalog. Review the publisher and licenses separately. If the browser blocks downloads, use local ZIP import.
