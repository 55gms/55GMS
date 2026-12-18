// TMDB ID -> exact Internet Archive item and derivative. Check the item's
// public-domain designation and the specific edition before adding a film.
const films = new Map([
  ["movie/3085", "HisGirlFriday/MoviePowderPresentsHisGirlFriday.mp4"],
  ["movie/961", "TheGeneral1926/The_General_1926_720p.mp4"],
  ["movie/653", "Nosferatu1922/Nosferatu.mp4"],
  ["movie/24452", "TheLittleShopOfHorrors1960/The-Little-Shop-of-Horrors.mp4"],
  ["movie/2981", "TheLostWorld1925/TheLostWorld1925_512.mp4"],
]);

export const archiveTitles = [...films.keys()];

export async function fetchArchiveMovie(title, options) {
  const file = films.get(title);
  if (!file) throw new Error("Unknown archive title");
  // The download endpoint assigns a storage mirror. Only follow a redirect
  // to the same item on an HTTPS Archive mirror, never a caller-supplied URL.
  let url = new URL("https://archive.org/download/" + file);
  for (let hop = 0; hop <= 3; hop++) {
    const response = await fetch(url, { ...options, redirect: "manual" });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) break;
    url = new URL(location, url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !/^(?:ia|dn)\d+\.[a-z]{2}\.archive\.org$/.test(url.hostname) ||
      !/^\/\d+\/items\//.test(url.pathname) ||
      url.pathname.replace(/^\/\d+\/items\//, "") !== file
    )
      break;
  }
  throw new Error("Unexpected Archive mirror redirect");
}
