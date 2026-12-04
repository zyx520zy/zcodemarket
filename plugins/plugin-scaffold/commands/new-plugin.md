---
description: Scaffold a new ZCode plugin under plugins/ and register it in the marketplace catalog
argument-hint: <plugin-name> [one-line description]
---

# New plugin scaffold

Create a new ZCode plugin inside this marketplace repository. The arguments are: a plugin name, followed by an optional one-line description. If no description is given, ask the user for one before writing files.

## Rules

- The plugin name must match `^[a-z0-9][a-z0-9._-]{0,127}$` and must not already exist under `plugins/`.
- Never overwrite existing files. If the target directory already exists, stop and report it.

## Steps

1. Validate the name and compute the target path `plugins/<name>/`.
2. Create `plugins/<name>/.zcode-plugin/plugin.json`:

   ```json
   {
     "name": "<name>",
     "version": "0.1.0",
     "description": "<description>",
     "author": { "name": "<the user's GitHub username or team>" },
     "skills": "./skills"
   }
   ```

   Include `"skills": "./skills"` only if the plugin provides skills; for a commands-only plugin use `"commands": "./commands"` instead.

3. Create the starter for each declared component:
   - For skills: `plugins/<name>/skills/<name>/SKILL.md` with YAML frontmatter (`name` identical to the folder name, `description` stating when to use the skill) and at least one concrete instruction section implementing the plugin's purpose.
   - For commands: `plugins/<name>/commands/<name>.md` with frontmatter `description` and `argument-hint`, plus the command body.
4. Append one entry to the root `marketplace.json` `plugins` array, preserving all existing entries and their order:

   ```json
   {
     "name": "<name>",
     "source": "./plugins/<name>",
     "version": "0.1.0",
     "description": "<description>",
     "displayName": "<Display Name>",
     "category": "developer-tools"
   }
   ```

   Add `displayName_i18n` / `description_i18n` with a `zh-CN` translation when the description is user-facing. Choose the closest category: `developer-tools`, `productivity`, `utilities`, `legal`, `template`, `finance`, `other`.

5. Run `python3 scripts/validate.py` from the repository root and fix every reported error.
6. Report the created files and remind the user to commit and open a pull request to this marketplace.
