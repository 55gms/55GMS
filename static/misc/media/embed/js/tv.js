const params = new URLSearchParams(window.location.search);
const showId = mediaPlayer.positiveInteger(params.get("id"));
if (!showId) window.location.href = "/";

function play() {
  const season = mediaPlayer.positiveInteger(params.get("s"), "1");
  const episode = mediaPlayer.positiveInteger(params.get("e"), "1");
  window.location.href = mediaPlayer.embedUrl(showId, season, episode);
}
