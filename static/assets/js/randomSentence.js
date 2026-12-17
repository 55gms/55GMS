document.addEventListener("DOMContentLoaded", function () {
  fetch("/assets/json/quotes.json")
    .then((response) => response.json())
    .then((data) => {
      const sub = document.getElementById("sub");
      const text = document.createElement("span");
      text.className = "sub-text";
      sub.replaceChildren(text);
      const randomQuote = data[Math.floor(Math.random() * data.length)];
      text.innerHTML = randomQuote;

      sub.addEventListener("click", function () {
        const randomQuote = data[Math.floor(Math.random() * data.length)];
        text.innerHTML = randomQuote;
        text.classList.remove("pop");
        void text.offsetWidth;
        text.classList.add("pop");
      });

      text.addEventListener("animationend", function () {
        text.classList.remove("pop");
      });
    })
    .catch((error) => {
      document.getElementById("sub").innerHTML =
        "idk what happened something broke";
    });
});
