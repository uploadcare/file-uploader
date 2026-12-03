---
title: "Custom lint rules here are Biome GritQL plugins, and their regexes must not capture"
author: Nd0ut
date: 2026-12-03
branch: feat/v2-migration
cost: { minutes: 16, tokens: 126758 }
id: l-03cfcbf7
scope: repo
status: active
src: agent
touches:
  - biome.json
  - src/blocks/Thumb/Thumb.ts
  - src/utils/cdn/operations.ts
---

## Decided
A project-specific lint rule that Biome has no built-in for is written as a GritQL plugin and listed under `plugins` in the Biome config. The first one forbids CDN URLs built by hand (a template that puts a uuid before a slash, or any string with the `/-/` separator); CDN URLs, including ones used only as dedupe or cache keys, come from the cdn-url library.
The owner asked to prefer the tiny CDN URL API to cut bundle size. Measured on the thumbnail URL (2026-12-04, cdn-url 6.25.1), it made every uploader bundle larger, so it was not adopted. A URL that is another URL plus operations is built by appending through the existing helper, which was the owner's follow-up suggestion and came out smallest.

## Tried and ruled out
Nothing else was tried: `noRestrictedImports` cannot express "this string shape", so a plugin was the only fit.
- Tiny API in the thumbnail only: +255 raw bytes on the regular uploader bundle. It adds its own code and removes nothing, because the parse/serialize stack stays in the bundle through the initial crop, the upload-entry parse, the add-from-CDN-URL API and the editor. It also stops rejecting malformed stored modifiers.
- Two full serialize calls (source URL and thumbnail URL): works, 42 raw bytes larger than appending through the helper.

## Watch out
- A capturing group in a Grit regex makes the whole plugin fail with "regex pattern matched 1 variables, but expected 0", reported as an info, so the lint run still exits clean and the rule silently does nothing. Use `(?:...)`.
- The rule is name-based: a uuid in a variable not named like one, or joined with `+`, gets past it.
- Scoping to non-test source is done inside the plugin with `$filename`, not through Biome overrides.
- After writing a plugin, prove it on a file that should fail before trusting a clean run.

In the code: `biome-plugins/no-hand-built-cdn-url.grit`, `biome.json` (`plugins`), `src/blocks/Thumb/Thumb.ts` (`_cdnUrls`), Biome 2.4.6, PR #1128 on `fix/thumb-size-after-view-switch`.
- Compare raw bytes for a change this small: brotli moved about 90 B between builds on bundles whose raw size did not change at all.
- Tiny can only pay off if the whole uploader drops the parse stack; that costs documented behaviour and is a separate decision. The preference for smaller bundles stands, so re-measure when the library or the call sites change.

In the code: `src/blocks/Thumb/Thumb.ts` (`_cdnUrls`), `src/utils/cdn/operations.ts` (`withOperations`), `@uploadcare/cdn-url/tiny` (`tinyBuild`, `normalizeModifiers`, `joinModifiers`), `web/uc-file-uploader-regular.min.js` 382,904 → 383,159 (tiny) / 382,862 (helper), PR #1128.
