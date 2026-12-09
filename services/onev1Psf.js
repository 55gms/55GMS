// Stand-ins for Playtika's platform services (PSF), which 1v1.LOL 4.46 signs
// in to on load alongside its own backend (docs/1v1-backend.md). Nothing here
// identifies anyone: the game only needs well-formed answers to go on.
// Shapes are the build's own classes (RegistrationResponse, ConnectResponse,
// ResponseBody, UserResponse).

const FAR_FUTURE = "2099-01-01T00:00:00Z";
// JWT-shaped: the game splits PSF tokens on "." like its own login token.
const TOKEN =
  "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0.eyJzdWIiOiJnbXMifQ.gms";

export function psfAnswer(path) {
  // Registration and connect calls of every *-user-registration-service.
  if (/user-registration-service\//.test(path)) {
    return {
      connectResult: "Connect",
      loginToken: TOKEN,
      installationToken: "gms-installation",
      firstRegistration: false,
    };
  }
  if (/^login-service\/me\b/.test(path)) {
    return { userId: "gms", userReferenceId: "gms" };
  }
  if (/^login-service\//.test(path)) {
    return {
      sessionToken: TOKEN,
      refreshToken: TOKEN,
      userReferenceId: "gms",
      expirationTimeUtc: FAR_FUTURE,
    };
  }
  // Analytics streams: accepted and dropped.
  if (/event-stream\//.test(path)) return {};
  // Push messaging: no server, so nothing to connect to.
  if (/^messaging-nucleus\//.test(path)) return null;
  return {};
}

export function mountPsf(router) {
  router.all("/1v1/psf/*", (req, res) => {
    const answer = psfAnswer(String(req.params[0] || ""));
    if (answer === null) return res.status(404).json({});
    res.json(answer);
  });
}
