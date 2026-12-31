# The site generator

Dev tooling, not built into `dist/` and not shipped: the site's **Changelog** (a page per released version) and **Guides**, built
from what the repository holds into a folder GitHub Pages serves. The generated HTML is never committed.

## Scenarios

- **A visitor** reads what changed in a version, or follows a guide from a problem of their own to the steps that solve it; a change
  with a guide links to it, and the guide links back to the version it needs.
- **A release** gets its version page from `CHANGELOG.md` alone, with no one's action. A summary and the «New» group can be added
  later.
- **A writer of guides** adds a folder under `docs/guides/`; the build refuses what would break the site and names the file and line.

## Commands

```bash
yarn site build [--out <dir>]   # write the site (default _site); asks neither npm nor the web
yarn site check [<slug> …]      # what a release can break: commands and links of guides; without a slug also versions with no page
yarn site pending               # versions on npm with no live page (or not askable now), and versions with no summary or «New» list
```

A build replaces its own earlier output only (the manifest `.site-build.json` in it); a folder holding anything else is refused, and so are `docs/`, the repository and
any link that leads into them. Two builds into one folder at once are not guarded against.

`check` reads the commands from `docs/commands.md` at the newest `v*` tag, not from `main`. A guide's commands are looked for in all a reader sees (title, description, prose, code), in the reference in code only.
A build never does either: one stale
guide must not hold back a new version's page.

## What it reads

| Source | What it gives |
|---|---|
| `CHANGELOG.md` | every released section (`Unreleased` is never shown) |
| `docs/changelog/releases.json` | per version `summary` (1–2 sentences), `new` (entry addresses; `[]` when nothing is new), and `released` (a date) only for a version the CHANGELOG lacks |
| `docs/guides/<slug>/index.md`, `*.png` | a guide and its pictures |
| `docs/` | copied as it is, without the guides' `.md` and `releases.json`; `docs/site.css` adds to `commercial/commercial.css`. `sitemap.xml` and `robots.txt` are written by the build |

The site's icon is `docs/favicon.svg`, the robot of the hero picture redrawn; `docs/favicon.ico` is the same at 16, 32 and 48 px: replace both together.
Every page links them but the frozen licence page, where a browser asks for `/favicon.ico` by itself. The home page keeps its own copy of the base
styles, so a change of `commercial.css` to the frame (top edge, commands, footer) goes into `docs/index.html` too; a test compares them.

**Never edit a released section of `CHANGELOG.md` for the site:** a bot run from a git checkout announces every line a pull added.
So a guide names its entries (`features`), and the «New» group lives in `releases.json`.

An entry's address is the first eight words of its headline (`#general-is-now-a-chat-with-an-agent`), `-2` for a repeat.

## A guide

A minimal guide, `docs/guides/<slug>/index.md` with its picture beside it (a test builds this very example):

```markdown
---
title: What the reader will be able to do
description: The problem in one line, as the list shows it.
group: Many projects at once
published: 2026-01-31
updated: 2026-01-31
next:
  - [All commands](https://github.com/olosegres/charness/blob/main/docs/commands.md)
---
The problem, two to four sentences.

The way out, one to three sentences.

![What the picture shows](picture.png)

## The action

1. Steps.

## Watch for

- One to three limits.
```

The front matter takes one `key: value` a line, without quotes or comments:

- `group`: one of `guideGroups` in `siteFacts.ts`.
- `since` (optional): the lowest version the steps work in.
- `features` (optional): `- <version>#<entry address>` items, the changes the guide is about.
- `next`: 1 or 2 items, each another guide's slug or `[text](https://…)`.

«Read next» and the install line are written by the generator. A picture is a PNG of the guide's folder, shot at two pixels to a point.

A block of commands or a file's text names its language (` ```bash `, ` ```ini `): on a phone it scrolls, so that no line looks like two. A
prompt to copy has none, and wraps.

## Publishing

The site is at `https://charness.app/`, a custom domain of GitHub Pages. The domain is a setting of Pages (a deploy from Actions
ignores any `CNAME` file) and `docs/CNAME` for the branch source. The build stops unless `docs/CNAME` is there and names the
host of `siteBaseUrl`, and every page of `docs/` has in its head exactly one `<link rel="canonical">`, with its own address; the
licence's page keeps the address it was published under. A link that leads nowhere is named at the line it is written on (guide,
CHANGELOG or page of `docs/`).

Pages are read as tags, not as text (`htmlTags.ts`): comments and the content of `script`, `style`, `noscript`, `title` and the
like hold none, what is in a `<template>` is inert, the head ends where body content begins, and numeric character references
and the five XML names are decoded (a `rel` with any other reference stops the build). It is not a full HTML parser: it reads
the markup these pages are written in, not every repair a browser makes of broken markup.

`.github/workflows/site.yml` builds on a push to `main` that touches `docs/**`, `CHANGELOG.md` or `src/site/**`, after every run of
«Release to npm», and on a dispatch. It deploys only while the repository's Pages source is «GitHub Actions»; with the source on
`main` `/docs` it only builds, and `docs/` as it stands in git has no dead link (a unit test).

## Files

`cli.ts` (I/O and commands), `siteSources.ts` (reads the repository), `planSite.ts` (the whole site from those sources),
`network.ts` (bounded reads), `releases.ts` and `changelogPages.ts`, `guides.ts` and `guidePages.ts`, `renderPage.ts`, `markdown.ts`, `patchPages.ts` (the menu
put into the copies of the home and commercial pages), `siteLinks.ts` and `htmlTags.ts`, `checkSite.ts`, `writeSite.ts` (the output folder), `siteFacts.ts` (name, address, menu, groups,
layout limits).
