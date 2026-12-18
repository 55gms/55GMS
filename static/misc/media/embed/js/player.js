(() => {
  const frame = document.getElementById("iframe");
  const match = location.pathname.match(
    /^\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)\/?$/,
  );
  if (!match) return mediaPlayer.unavailable(frame);
  mediaPlayer.playFile(frame, match[1]);
})();
