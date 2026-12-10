// Which browser the Playwright scripts launch. Google Chrome by default.
// Set CHROME_PATH to another Chromium build to use it instead, for example
// Debian's /usr/bin/chromium on arm64 Linux, where Google Chrome isn't made.
export function browserTarget() {
  const executablePath = process.env.CHROME_PATH;
  return executablePath ? { executablePath } : { channel: "chrome" };
}
