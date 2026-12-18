// Keep the credential form on a separate, script-free document. No analytics,
// ads, game scripts, cloud saves or third-party resources run here.
function escape(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

export function accountPage({ uuid, host, connected, message }) {
  const account = `<input type="hidden" name="account" value="${escape(uuid)}">`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sports connection · 55GMS</title>
  <link rel="stylesheet" href="/assets/sports/css/account.css?v=1">
</head>
<body>
  <main>
    <nav><a href="/sports">← Sports</a><a href="/profile">My profile</a></nav>
    <section>
      <header>
        <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
          <path d="M7 3h10v7a5 5 0 0 1-10 0zM7 5H3v2a5 5 0 0 0 4.5 5M17 5h4v2a5 5 0 0 1-4.5 5M12 15v5m-4 1h8"/>
        </svg>
        <h1>Sports connection</h1>
      </header>
      <p class="host">${escape(host)}${connected ? "<span>Connected</span>" : ""}</p>
      <p>Use the <code>SPORTS_API_TOKEN</code> from your Match API server. 55GMS saves it encrypted for your account and sends it to the configured API and media servers.</p>
      ${message ? `<p role="alert">${escape(message)}</p>` : ""}
      <form method="post" action="/api/sports/account" autocomplete="off">
        ${account}
        <label for="token">${connected ? "New API token" : "API token"}</label>
        <input id="token" name="token" type="password" required minlength="64" maxlength="64" pattern="[a-fA-F0-9]{64}" autocomplete="off" spellcheck="false" placeholder="Paste your 64-character token">
        <button type="submit" name="action" value="save">${connected ? "Replace token" : "Connect Sports"}</button>
      </form>
      ${
        connected
          ? `<form method="post" action="/api/sports/account">
        ${account}
        <button class="remove" type="submit" name="action" value="remove">Remove saved token</button>
      </form>`
          : ""
      }
    </section>
  </main>
</body>
</html>`;
}
