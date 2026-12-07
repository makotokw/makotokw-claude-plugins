# makotokw-claude-plugins

Public custom skills for Claude. Skills (`SKILL.md`) work anywhere Claude does — Claude Code, claude.ai (web/desktop), and the API — but each surface installs them differently.

## Installation

### Claude Code

This repository is also distributed as a Claude Code plugin marketplace:

1. Add this repository as a plugin marketplace:
   ```
   /plugin marketplace add makotokw/makotokw-claude-plugins
   ```
2. Install the plugin:
   ```
   /plugin install makotokw@makotokw-claude-plugins
   ```

### claude.ai (web/desktop)

claude.ai has no marketplace/plugin mechanism; skills are uploaded individually:

1. Download or clone this repository, then zip the skill folder you want (e.g. `skills/example-skill/`) so the `SKILL.md` file is at the top level of the zip.
2. In claude.ai, go to **Settings > Capabilities > Skills** and upload the zip.

## Available skills

See [`skills/`](skills/) for the current list of skills and what each one does.

## Contributing

This repository only accepts skills that are safe to publish (no personal data, internal-only logic, or secrets). See [AGENTS.md](AGENTS.md) for the full guidelines.

## License

[MIT](LICENSE)

## Reference

- https://code.claude.com/docs/en/plugin-marketplaces
