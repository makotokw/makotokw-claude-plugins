# AGENTS.md

## Overview

This repository manages public custom skills.
It uses the Claude plugin marketplace format and stores instruction documents that are easy for other agents to reuse.
The main deliverables are Markdown instruction documents; this is not currently an application with a build step.

## Priority of instruction files

- In this repository, AGENTS.md is treated as the primary set of working instructions.
- CLAUDE.md is an entry point that references AGENTS.md; if content overlaps or conflicts, AGENTS.md takes precedence.
- If a subdirectory has additional instruction files, the more specific (closer) instructions take precedence, unless they conflict with the language policy below without an explicit reason.

## Language policy

Agents working in this repository should write all deliverables in English, in principle (see the skill document policy below for an exception for Japanese-targeted skills).

## General policy

- Write human-facing text (README, descriptions, documentation, comments, config descriptions, etc.) in English.
- Command names, API names, file names, config keys, and other proper/technical terms may be kept as-is where appropriate.
- Match the style and terminology of existing files.

## Skill document policy

- By default, write the body of each skill document in English.
- If a skill is specifically intended for a Japanese audience (its subject, output, or users are Japanese-specific), write the body in Japanese instead.
- Write the frontmatter `description` in the same language as the body, in clear, natural phrasing aimed at the user.
- `name` is used as the skill identifier, so keep it lowercase letters, numbers, and hyphens only.
- Organize each skill so its trigger conditions, steps, and output format are clearly understandable.

## Publishing policy

- Do not add skills that contain personal information, internal-only business logic, or confidential information.
- Only manage content in this repository that is fine to make public.

## Commit policy

- Do not create git commits on your own initiative. Staging and committing changes is done by the human maintainer.
- You may run read-only git commands (status, diff, log) freely, but leave `git add` / `git commit` to the human unless explicitly asked to commit.
