document.addEventListener("DOMContentLoaded", function () {
  const id = mediaPlayer.positiveInteger(
    new URLSearchParams(window.location.search).get("id"),
  );
  if (!id) return window.location.replace("/");
  mediaPlayer.load(id);
});
