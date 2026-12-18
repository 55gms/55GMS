document.addEventListener("DOMContentLoaded", function () {
  const id = mediaPlayer.positiveInteger(
    new URLSearchParams(window.location.search).get("id"),
  );
  window.location.href = id ? mediaPlayer.embedUrl(id) : "/";
});
