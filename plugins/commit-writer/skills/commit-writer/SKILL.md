---
name: commit-writer
description: Generate a conventional commit message from the current staged changes. Use when the user asks to write, draft or improve a commit message, or before making a git commit.
---

# Commit Writer

Write a Conventional Commits style commit message for the current work.

## Steps

1. Inspect the repository state:
   - Run `git diff --staged` for staged changes and `git status --short` for context.
   - If the staged diff is empty, fall back to `git diff` (unstaged) and say so in the output.
   - If the directory is not a git repository, ask the user to describe the change and continue with that description.
2. Analyze the change: identify the touched areas, the intent (new feature, bug fix, refactor, docs...) and any user-visible impact. Never invent changes that are not in the diff.
3. Compose the message:
   - Header: `type(scope): subject`. Type is one of `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`. Scope is optional and derived from the main area touched. Subject uses the imperative mood, is at most 50 characters, lower-case, with no trailing period.
   - Body (only when it adds value): 1-3 short lines explaining what and why, wrapped at 72 characters.
4. Output the final commit message in a fenced code block, then one short line stating the diff source used (staged / unstaged / user description). Do not run `git commit` unless the user explicitly asks for it.
