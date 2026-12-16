document.addEventListener("DOMContentLoaded", function () {
  fetch("/assets/json/quotes.json")
    .then((response) => response.json())
    .then((data) => {
      const sub = document.getElementById("sub");
      const randomQuote = data[Math.floor(Math.random() * data.length)];
      sub.innerHTML = randomQuote;

      sub.addEventListener("click", function () {
        const randomQuote = data[Math.floor(Math.random() * data.length)];
        sub.innerHTML = randomQuote;
        sub.classList.remove("pop");
        void sub.offsetWidth;
        sub.classList.add("pop");
      });

      sub.addEventListener("animationend", function () {
        sub.classList.remove("pop");
      });
    })
    .catch((error) => {
      document.getElementById("sub").innerHTML =
        "idk what happened something broke";
    });
});
