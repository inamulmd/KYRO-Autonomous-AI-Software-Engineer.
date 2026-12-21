const form = document.querySelector("form");
const receipt = document.querySelector("#receipt");
const field = document.querySelector("#name");

form.addEventListener("submit", event => {
  event.preventDefault();
  if (!field.value.trim()) return;
  document.querySelector("#confirmation").textContent = "All set, " + field.value.trim() + "!";
  form.hidden = true;
  receipt.hidden = false;
});

document.querySelector("#reset").addEventListener("click", () => {
  form.reset();
  receipt.hidden = true;
  form.hidden = false;
  field.focus();
});
