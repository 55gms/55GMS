(() => {
  const frame = document.getElementById("iframe");
  const match = location.pathname.match(
    /^\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)\/?$/,
  );
  if (!match) return mediaPlayer.unavailable(frame);
  const [type, id] = match[1].split("/");
  if (type === "movie") return mediaPlayer.load(id);
  mediaPlayer.playFile(frame, match[1]);
})();
