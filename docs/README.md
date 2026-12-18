# Documentation

## Getting started

| Guide                              | What it covers                                                     |
| ---------------------------------- | ------------------------------------------------------------------ |
| [Setup](setup.md)                  | Installing, running, the database, optional features, all settings |
| [Self-hosting](self-hosting.md)    | Running your own copy on a VPS, Render, Koyeb or GitHub Codespaces |
| [Contributing](../CONTRIBUTING.md) | Making changes and opening a pull request                          |

## Features

| Guide                             | What it covers                                    |
| --------------------------------- | ------------------------------------------------- |
| [Chat](chat-setup.md)             | Chat setup, API routes and Socket.IO events       |
| [Cloud saves](cloud-saves.md)     | Per-game saves, conflicts and the save API        |
| [Music](music.md)                 | The music page, player, library and cache         |
| [Premium billing](billing.md)     | Stripe setup, subscriptions, refunds              |
| [Multiplayer](multiplayer.md)     | Games that run on the 55GMS multiplayer server    |
| [1v1.lol backend](1v1-backend.md) | The calls 1v1.lol makes and how they are answered |

## Internals

| Guide                                         | What it covers                                     |
| --------------------------------------------- | -------------------------------------------------- |
| [Proxy stack](proxy-stack.md)                 | Scramjet, Epoxy, Wisp servers and upgrades         |
| [Page swap](page-swap.md)                     | In-place navigation, and how to write page scripts |
| [Unity loading screens](unity-cdn-loaders.md) | Loading Unity games from the CDN                   |

## Production

These describe the server behind 55gms.com. You do not need them to run your own copy.

| Guide                                 | What it covers                                |
| ------------------------------------- | --------------------------------------------- |
| [Deploying 55GMS](deploy.md)          | The deploy pipeline, the build, and rollbacks |
| [Handles rollout](handles-rollout.md) | The one-off move from usernames to handles    |
