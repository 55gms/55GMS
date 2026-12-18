# Contributing to 55GMS

Thank you for helping out. This guide covers reporting problems, making changes and opening a pull request.

## Reporting problems

- **Bugs:** [open a bug report](https://github.com/55gms/55GMS/issues/new/choose) with the steps to reproduce it.
- **Security problems:** [report them privately](https://github.com/55gms/55GMS/security/advisories/new). Do not open a public issue.

## Making a change

1. [Fork the repository](https://github.com/55gms/55GMS/fork) and clone your fork.
2. Create a branch from `main`:

   ```bash
   git checkout -b fix/short-description
   ```

3. Install and run the site from source:

   ```bash
   npm install
   npm run dev
   ```

4. Make your change and check it in the browser at <http://localhost:8080>.
5. If you changed anything in `static/`, check that it still works when built:

   ```bash
   npm run serve
   ```

6. Format the `.js` and `.md` files you changed:

   ```bash
   npx prettier --write path/to/file.js
   ```

7. Commit, push, and open a pull request against `main`.

The [setup guide](docs/setup.md) explains how to turn on accounts, chat and other optional features. The [documentation index](docs/README.md) lists the guides to each part of the code. Read [Page swap](docs/page-swap.md) before you write a page script.

## Commit messages

Start each message with its type:

| Type       | Use it for                        | Example                                      |
| ---------- | --------------------------------- | -------------------------------------------- |
| `feat`     | A new feature or game             | `feat(games): add Slime Dunk`                |
| `fix`      | A bug fix                         | `fix(chat): keep the draft after a refresh`  |
| `docs`     | Documentation                     | `docs: correct the database steps`           |
| `perf`     | A speed improvement               | `perf(games): load covers as they scroll in` |
| `refactor` | A change that alters no behaviour | `refactor(saves): split the upload handler`  |
| `chore`    | Maintenance                       | `chore: update dependencies`                 |

## Adding a game

A game is split between two repositories:

- **[55gms/assets](https://github.com/55gms/assets)** holds the game's files and cover in `misc/<folder>/`. jsDelivr serves them.
- **This repository** holds only the game's HTML pages in `static/misc/<folder>/`, and its entry in `static/assets/json/load/g.json`.

The [add-game guide](.claude/skills/add-game/SKILL.md) has the full steps.

## Pull requests

- Keep each pull request to one change.
- Say what changed and why, and how you checked it.
- Add screenshots for visual changes.
- Update the documentation if setup or behaviour changes.
- Never commit `.env` or any other secret.

By contributing, you agree that your work is licensed under the [GNU AGPL v3.0](LICENSE).
