# Self-hosting

How to put your own copy of 55GMS online. The host must run Node.js and support WebSockets, so static hosts such as GitHub Pages, Netlify and Cloudflare Pages will not work.

| Option                                  | Best for                       |
| --------------------------------------- | ------------------------------ |
| [VPS](#vps)                             | A permanent site               |
| [Render or Koyeb](#render-or-koyeb)     | A quick hosted copy            |
| [GitHub Codespaces](#github-codespaces) | Trying it out, temporary links |

## VPS

These steps are for Debian or Ubuntu. You need a user with `sudo`, and a domain name for HTTPS.

### 1. Install Node.js and pm2

[pm2](https://pm2.keymetrics.io) keeps the server running and restarts it if it crashes.

```bash
sudo apt-get update
sudo apt-get install -y curl git
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt-get install -y nodejs
sudo npm install -g pm2
```

### 2. Install 55GMS

```bash
git clone --depth 1 https://github.com/55gms/55GMS.git
cd 55GMS
npm install
```

For accounts, chat and other optional features, follow [Accounts and chat](setup.md#accounts-and-chat) now, before you build.

### 3. Build and start

```bash
npm run build
pm2 start index.js --name 55gms
pm2 save
pm2 startup
```

`pm2 startup` prints a command. Run it, and the site will start again after a reboot.

Check that the site answers:

```bash
curl -I http://localhost:8080
```

This runs one process, which suits most copies. `ecosystem.config.cjs` is the configuration for 55gms.com: it starts 10 processes, and chat then needs `REDIS_URL`.

### 4. Add a domain and HTTPS

The proxy only works over HTTPS. [Caddy](https://caddyserver.com/docs/install) gets certificates for you and passes WebSockets through without extra settings.

1. Point your domain's DNS at the server, and open ports 80 and 443.
2. Install Caddy.
3. Put this in `/etc/caddy/Caddyfile`, with your own domain:

   ```
   example.com {
       reverse_proxy localhost:8080
   }
   ```

4. Run `sudo systemctl reload caddy`, then open your domain.

### Updating

```bash
cd 55GMS
git pull
npm install
npm run build
pm2 restart 55gms
```

If you use a database, back it up first and check [Upgrading a database](setup.md#upgrading-a-database).

### Useful commands

| Command             | What it does         |
| ------------------- | -------------------- |
| `pm2 status`        | Shows if it is up    |
| `pm2 logs 55gms`    | Shows the server log |
| `pm2 restart 55gms` | Restarts the server  |
| `pm2 stop 55gms`    | Stops the server     |

## Render or Koyeb

1. Open the deploy page and sign in:
   - [Deploy to Render](https://render.com/deploy?repo=https://github.com/55gms/55GMS)
   - [Deploy to Koyeb](https://app.koyeb.com/deploy?type=git&repository=github.com/55gms/55GMS&branch=main&name=55gms)
2. If asked for a start command, use `node .`.
3. Deploy, then open the address the host gives you.

HTTPS is included. To turn on optional features, add the [settings](setup.md#settings) as environment variables on the host, with a PostgreSQL database the host can reach.

## GitHub Codespaces

A Codespace stops after a while without use, so treat it as a temporary copy.

1. On the [repository page](https://github.com/55gms/55GMS), select **Code**, then **Codespaces**, then **Create codespace on main**.

   ![The Code menu on the repository page](https://github.com/user-attachments/assets/f39210a7-33a2-4ee8-b8da-97a894ddbf03)

2. Wait for setup to finish. It installs, builds and starts the site for you.
3. When a message says the app is running on port 8080, select **Make Public** to let other people open it.

   ![The message with the Make Public button](https://github.com/user-attachments/assets/7ebef636-6cde-474e-9ccc-b93f32906fe3)

4. Open the **Ports** tab and select the address for port 8080.

   ![The Ports tab with the site's address](https://github.com/user-attachments/assets/38b12552-aedb-442e-93c9-d2cda4904e49)

If the site is not running, for example after the Codespace has stopped, start it in the terminal:

```bash
node .
```
