<div align="center">

<a href="https://55gms.com"><img src="static/img/55gms.png" alt="55GMS logo" width="96" height="96"></a>

# 55GMS

55GMS is an open-source website for unblocked games, apps and web browsing. It serves a catalogue of more than 500 games alongside a built-in web proxy, with optional accounts, chat, music and cloud saves.

[![Site](https://img.shields.io/website?url=https%3A%2F%2F55gms.com)](https://55gms.com)
![Uptime](https://img.shields.io/uptimerobot/ratio/7/m793507060-97e6bef63b62591b668ced4f)
![Commit activity](https://img.shields.io/github/commit-activity/w/55gms/55gms)
![Repository size](https://img.shields.io/github/repo-size/55gms/55gms)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE)

[Website](https://55gms.com) · [Setup](docs/setup.md) · [Self-hosting](docs/self-hosting.md) · [Documentation](docs/README.md) · [Contributing](CONTRIBUTING.md)

</div>

## Features

These work with no configuration:

- **Games and apps:** a searchable catalogue, with every game on one shared play page.
- **Web proxy:** in-browser proxying built on Scramjet, Epoxy and Wisp.

These are optional, and stay off until you [configure them](docs/setup.md#optional-features):

- **Accounts and chat:** direct messages, group chats and friends, in real time.
- **Cloud saves:** progress saved for each game and synced between devices.
- **Music:** a player with playlists, lyrics and a personal library.
- **[Sports](docs/sports.md)** lets signed-in viewers browse current events, upcoming games and 24/7 TV. Match playback selects a working stream automatically.
- **Premium:** paid subscriptions through Stripe.

## Quick start

You need [Git](https://git-scm.com) and [Node.js](https://nodejs.org) 24.

```bash
git clone --depth 1 https://github.com/55gms/55GMS.git
cd 55GMS
npm install
npm start
```

Open <http://localhost:8080>. Games, apps and the proxy work straight away, without a `.env` file or a database.

To turn on accounts, chat and the other optional features, follow the [setup guide](docs/setup.md).

## Connect Sports

The Sports page uses existing 55GMS accounts and a separately operated Match API. The website can run without that service. To enable Sports, arrange access with the API operator, configure the website's server environment and follow the [connection guide](docs/sports.md). The operator must pair the website's public verification key before it can access listings or video. A new installation has its own signing identity.

## Deployment

55GMS needs a host that runs Node.js and supports WebSockets. Static hosts such as GitHub Pages, Netlify and Cloudflare Pages will not work.

| Option            | Best for                       | Get started                                                                                                       |
| ----------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| VPS               | A permanent site               | [VPS guide](docs/self-hosting.md#vps)                                                                             |
| Render            | A quick hosted copy            | [Deploy to Render](https://render.com/deploy?repo=https://github.com/55gms/55GMS)                                 |
| Koyeb             | A quick hosted copy            | [Deploy to Koyeb](https://app.koyeb.com/deploy?type=git&repository=github.com/55gms/55GMS&branch=main&name=55gms) |
| GitHub Codespaces | Trying it out, temporary links | [Codespaces guide](docs/self-hosting.md#github-codespaces)                                                        |

## Tech stack

| Part     | Built with                                          |
| -------- | --------------------------------------------------- |
| Server   | Node.js, Fastify, Socket.IO                         |
| Database | PostgreSQL through Sequelize, with optional Redis   |
| Frontend | HTML, CSS and JavaScript, with no framework         |
| Proxy    | Scramjet, Epoxy and Wisp, all from Mercury Workshop |

## Project structure

```
index.js      Server entry point
config/       Database connection
models/       Database models
routes/       API routes
services/     Accounts, saves, billing, music and game backends
utils/        Shared server helpers
static/       Website source: pages, scripts, styles and game pages
scripts/      Build, database and game tools
deploy/       Production deploy scripts
docs/         Documentation
```

Game files live in a separate repository, [55gms/assets](https://github.com/55gms/assets), and are served through jsDelivr.

## Contributing

Bug fixes, new games and improvements are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) before you open a pull request.

- **Found a bug?** [Open an issue](https://github.com/55gms/55GMS/issues/new/choose).
- **Found a security problem?** [Report it privately](https://github.com/55gms/55GMS/security/advisories/new).

![Repobeats analytics](https://repobeats.axiom.co/api/embed/aa0d492e7df85dd81f1e15509991745130be77cd.svg "Repobeats analytics image")

## Credits

- [Mercury Workshop](https://github.com/MercuryWorkshop): Scramjet, Epoxy and Wisp
- [Interstellar](https://github.com/UseInterstellar/Interstellar): some of the proxy and navigation code
- [3kh0](https://gitlab.com/3kh0/3kh0-assets): some of the game sources

[![Contributors](https://contrib.rocks/image?repo=55gms/55GMS)](https://github.com/55gms/55GMS/graphs/contributors)

## License

55GMS is licensed under the [GNU Affero General Public License v3.0](LICENSE).
